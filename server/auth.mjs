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

function clientAddress(req) {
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
  let fails = 0;
  let lockedUntil = 0;

  const readCookie = (req) => {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`).exec(req.headers.cookie ?? '');
    return m ? m[1] : null;
  };
  const cookieFor = (req, value, maxAge) => {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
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
    checkPassword(password) {
      if (Date.now() < lockedUntil) throw new Error('Demasiados intentos. Espera un minuto.');
      const ok = verifyPassword(password, store.get('password'));
      if (ok) { fails = 0; return true; }
      if (++fails >= MAX_FAILS) { fails = 0; lockedUntil = Date.now() + LOCK_MS; }
      return false;
    },
  };
}
