// Cliente de la API local de Airzone (webserver en la red de casa, puerto 3000).
import os from 'node:os';
import { execFile } from 'node:child_process';
import { isPrivateIPv4 } from './domain.mjs';

// Busca en la tabla ARP del equipo (los vecinos de red que ya conoce) qué IP tiene una MAC.
// Sirve en Windows («arp -a»), macOS y Linux («arp -an»).
export function ipsFromArp(text, mac) {
  const want = String(mac ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (want.length !== 12) return [];
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const ip = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(line)?.[1];
    const m = /([0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5})/i.exec(line)?.[1];
    if (!ip || !m || !isPrivateIPv4(ip)) continue;
    const norm = m.split(/[:-]/).map((p) => p.padStart(2, '0')).join('').toLowerCase();
    if (norm === want) out.push(ip);
  }
  return out;
}

function readArp() {
  return new Promise((resolve) => {
    const args = process.platform === 'win32' ? ['-a'] : ['-an'];
    execFile('arp', args, { timeout: 4000, windowsHide: true }, (err, stdout) => resolve(err ? '' : stdout));
  });
}

const WRITE_GAP_MS = 500; // la máquina puede ignorar órdenes demasiado seguidas

export class Airzone {
  constructor(getHost) {
    this.getHost = getHost;
    this.queue = Promise.resolve();
    this.lastWrite = 0;
  }

  async request(method, path, body, { host = this.getHost(), timeout = 6000 } = {}) {
    if (!host) throw new Error('Aún no hay ninguna máquina configurada');
    let res;
    try {
      res = await fetch(`http://${host}/api/v1/${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new Error(`La máquina no responde en ${host}`);
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error('La máquina devolvió una respuesta que no se entiende'); }
    if (json?.errors?.length && !json.data && !json.systems) {
      throw new Error(`La máquina rechazó la orden: ${json.errors.map((e) => e.error ?? JSON.stringify(e)).join(', ')}`);
    }
    return json;
  }

  // El webserver es un aparato pequeño: las zonas se leen en cada sondeo, pero los datos del
  // sistema y del propio webserver (que casi nunca cambian) solo una vez por minuto.
  // Lecturas y escrituras van por la misma fila: el webserver se atasca si le llegan a la vez.
  exclusive(fn) {
    const result = this.queue.then(fn, fn);
    this.queue = result.catch(() => {});
    return result;
  }

  // Al cambiar de máquina se olvidan los datos de la anterior.
  forget() { this.info = null; }

  readAll() { return this.exclusive(() => this.readAllNow()); }

  async readAllNow() {
    const hvac = await this.request('POST', 'hvac', { systemID: 0, zoneID: 0 });
    if (!this.info || Date.now() - this.info.ts > 60_000) {
      const systems = await this.request('POST', 'hvac', { systemID: 127 }).catch(() => null);
      const webserver = await this.request('POST', 'webserver', {}).catch(() => null);
      this.info = { ts: Date.now(), systems: systems?.systems ?? this.info?.systems ?? [], webserver: webserver ?? this.info?.webserver ?? null };
    }
    return { hvac, systems: this.info.systems, webserver: this.info.webserver };
  }

  // Las escrituras van en fila y espaciadas.
  write(command) {
    const run = async () => {
      const wait = this.lastWrite + WRITE_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try {
        return await this.request('PUT', 'hvac', command);
      } finally {
        this.lastWrite = Date.now();
      }
    };
    return this.exclusive(run);
  }

  async probe(host, timeout = 900) {
    try {
      const ws = await this.request('POST', 'webserver', {}, { host, timeout });
      if (ws && (ws.ws_type || ws.mac)) return { host, type: ws.ws_type ?? '', firmware: ws.ws_firmware ?? '', mac: ws.mac ?? null };
    } catch { /* no es un Airzone */ }
    return null;
  }

  // Camino rápido: la máquina con esa MAC, si el equipo ya la tiene en su tabla ARP.
  async findByMac(mac) {
    for (const ip of ipsFromArp(await readArp(), mac)) {
      const hit = await this.probe(`${ip}:3000`, 2000);
      if (hit && (!hit.mac || hit.mac.toLowerCase() === mac.toLowerCase())) return hit;
    }
    return null;
  }

  // Recorre las subredes /24 del propio servidor buscando webservers Airzone.
  async discover() {
    const bases = new Set();
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list ?? []) {
        if (ni.family === 'IPv4' && !ni.internal && isPrivateIPv4(ni.address)) {
          bases.add(ni.address.split('.').slice(0, 3).join('.'));
        }
      }
    }
    const targets = [];
    for (const base of bases) for (let i = 1; i < 255; i++) targets.push(`${base}.${i}:3000`);
    const found = [];
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const hit = await this.probe(targets[next++]);
        if (hit) found.push(hit);
      }
    };
    await Promise.all(Array.from({ length: 48 }, worker));
    return found;
  }
}
