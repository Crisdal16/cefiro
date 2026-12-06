// Contraseña única (scrypt) y sesiones por cookie.
import crypto from 'node:crypto';
import { isPrivateIPv4 } from './domain.mjs';

const COOKIE = 'cefiro_sid';
const SESSION_MS = 90 * 86400e3;
const MAX_FAILS = 5;
const LOCK_MS = 60e3;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored ?? '').split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// Contra el «DNS rebinding»: sin contraseña, solo se atiende a nombres que no puede controlar una web ajena
// (IP de casa, localhost, el nombre del equipo, .local y Tailscale). Con contraseña, la cookie ya protege.
export function hostAllowed(hostHeader, { passwordSet, machineName = '' } = {}) {
  if (passwordSet) return true;
  const host = String(hostHeader ?? '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || isPrivateIPv4(host)) return true;
  if (host.endsWith('.local') || host.endsWith('.ts.net')) return true;
  return Boolean(machineName) && host === machineName.toLowerCase();
}

// Contra CSRF: lo que cambia algo debe venir como JSON (una web ajena no puede mandarlo sin permiso)
// y, si el navegador dice de dónde viene, desde el propio Céfiro.
export function writeAllowed(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  if (!/^application\/json/.test(req.headers['content-type'] ?? '')) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host.toLowerCase() === String(req.headers.host ?? '').toLowerCase(); } catch { return false; }
}

export const isLoopback = (req) => ['127.0.0.1', '::1'].includes(clientAddress(req));

export function clientAddress(req) {
  return String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
}

// ¿La petición llega directa desde la red de casa, sin proxy ni túnel por medio?
export function isDirectLocal(req) {
  const h = req.headers;
  if (h['x-forwarded-for'] || h['cf-connecting-ip'] || h.forwarded || h['x-real-ip']) return false;
  const addr = clientAddress(req);
  return addr === '::1' || isPrivateIPv4(addr) || /^f[cde]/i.test(addr);
}

export function createAuth(store) {
  // Intentos fallidos por dirección: un intruso no puede dejar fuera a los de casa.
  const tries = new Map();
  const outsideFails = [];
  let outsidePending = 0;

  const readCookie = (req) => {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`).exec(req.headers.cookie ?? '');
    return m ? m[1] : null;
  };
  const cookieFor = (req, value, maxAge) => {
    const secure = req.socket?.encrypted || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
  };

  return {
    passwordSet: () => Boolean(store.get('password')),
    isAuthed(req) {
      const token = readCookie(req);
      return Boolean(token) && store.sessions.valid(sha(token));
    },
    // Devuelve la cabecera Set-Cookie de una sesión nueva.
    startSession(req) {
      const token = crypto.randomBytes(32).toString('hex');
      store.sessions.prune();
      store.sessions.add(sha(token), Date.now() + SESSION_MS);
      return cookieFor(req, token, Math.floor(SESSION_MS / 1000));
    },
    endSession(req) {
      const token = readCookie(req);
      if (token) store.sessions.remove(sha(token));
      return cookieFor(req, '', 0);
    },
    setPassword(password) {
      if (typeof password !== 'string' || password.length < 8) throw new Error('La contraseña debe tener al menos 8 caracteres');
      store.set('password', hashPassword(password));
      store.sessions.clear();
    },
    async checkPassword(password, who = '', { slowMs = 2000 } = {}) {
      const now = Date.now();
      const t = tries.get(who) ?? { fails: 0, until: 0, strikes: 0, pending: 0 };
      tries.set(who, t);
      const busy = new Error('Demasiados intentos. Espera un poco antes de volver a probar.');
      if (now < t.until) throw busy;
      // Un solo intento a la vez por dirección, y pocos a la vez en total desde fuera: así nadie
      // lanza cientos en paralelo para colarse antes de que cuenten los fallos.
      // Bajo ataque (muchos fallos de fuera en el último minuto) los de fuera van de uno en uno.
      while (outsideFails.length && now - outsideFails[0] > LOCK_MS) outsideFails.shift();
      const maxOutside = outsideFails.length >= 30 ? 1 : 10;
      if (t.pending >= 1 || (who !== 'casa' && outsidePending >= maxOutside)) throw busy;
      t.pending++;
      if (who !== 'casa') outsidePending++;
      let ok;
      try {
        // Tope global para los de fuera: si hay muchos fallos en el último minuto (aunque cambien de
        // dirección), cada intento se frena unos segundos. No se rechaza: la contraseña buena entra igual.
        if (who !== 'casa') {
          while (outsideFails.length && now - outsideFails[0] > LOCK_MS) outsideFails.shift();
          if (outsideFails.length >= 30) await new Promise((r) => setTimeout(r, slowMs));
          if (Date.now() < t.until) throw busy;
        }
        ok = verifyPassword(password, store.get('password'));
      } finally {
        t.pending--;
        if (who !== 'casa') outsidePending--;
      }
      if (ok) { tries.delete(who); return true; }
      if (who !== 'casa') outsideFails.push(now);
      if (++t.fails >= MAX_FAILS) {
        // Cada bloqueo dura el doble que el anterior (1, 2, 4… minutos, hasta una hora).
        t.until = Date.now() + Math.min(LOCK_MS * 2 ** t.strikes, 60 * LOCK_MS);
        t.strikes++; t.fails = 0;
      }
      tries.set(who, t);
      // Si la tabla crece mucho, se olvidan primero las direcciones que no están bloqueadas.
      if (tries.size > 1000) {
        for (const [k, v] of tries) { if (v.until <= now && !v.pending) { tries.delete(k); if (tries.size <= 900) break; } }
      }
      return false;
    },
  };
}
