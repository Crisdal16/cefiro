// Céfiro: servidor propio para controlar un sistema Airzone por su API local.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Airzone } from './airzone.mjs';
import { openStore } from './store.mjs';
import { createAuth, isDirectLocal } from './auth.mjs';
import {
  normalizeAll, buildCommands, sceneCommands, validateScene, validateSchedule,
  parseDeviceHost, parseZoneKey, isDue, minuteStamp, bulkCommands, validateRule, ruleMatches, usageByDay, validatePlace,
} from './domain.mjs';

const PORT = Number(process.env.PORT ?? 8787);
const DATA_DIR = process.env.CEFIRO_DATA ?? path.join(os.homedir(), '.cefiro');
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const POLL_MS = 5_000;
const SAMPLE_MS = 5 * 60_000;

const store = openStore(DATA_DIR);
const auth = createAuth(store);
const airzone = new Airzone(() => store.get('host'));

if (process.env.AIRZONE_HOST && !store.get('host')) {
  const host = parseDeviceHost(process.env.AIRZONE_HOST);
  if (host) store.set('host', host);
}
if (!store.scenes.list().length) {
  store.scenes.add({ name: 'Confort 22°', mode: null, sleep: null, zones: { '*': { on: true, setpoint: 22 } } });
}
if (!store.get('seed_noche')) {
  // Punto de partida editable: todas las zonas a 20° y apagado automático a los 90 minutos.
  store.scenes.add({ name: 'Modo noche', mode: null, sleep: 90, zones: { '*': { on: null, setpoint: 20 } } });
  store.set('seed_noche', '1');
}
if (!store.get('seed_ventilar')) {
  // Airzone no tiene modo de mantenimiento. Esta escena ventila sin frío ni calor y se apaga sola,
  // útil para secar la batería interior después de usar frío.
  store.scenes.add({ name: 'Ventilar 30 min', mode: 4, sleep: 30, zones: { '*': { on: true, setpoint: null } } });
  store.set('seed_ventilar', '1');
}

// ---- Estado de la máquina (caché + sondeo) ----

const cache = { ts: 0, zones: [], systems: [], webserver: null, error: null, since: null };
let refreshing = null;

function refresh() {
  refreshing ??= (async () => {
    try {
      const { hvac, systems, webserver } = await airzone.readAll();
      if (cache.since) store.log('máquina', 'La máquina vuelve a responder');
      Object.assign(cache, { ts: Date.now(), zones: normalizeAll(hvac), systems, webserver, error: null, since: null });
    } catch (err) {
      if (!cache.since) { cache.since = Date.now(); store.log('máquina', `Sin respuesta: ${err.message}`); }
      cache.error = err.message;
    } finally {
      refreshing = null;
    }
    return cache;
  })();
  return refreshing;
}

async function send(commands, source, label) {
  for (const cmd of commands) await airzone.write(cmd);
  store.log(source, label);
  // El cambio de modo tarda un poco más en propagarse de la zona maestra a las demás.
  await new Promise((r) => setTimeout(r, commands.some((c) => c.mode != null) ? 1500 : 350));
  await refresh();
}

async function runScene(scene, source) {
  await refresh();
  if (cache.error) throw new Error(cache.error);
  const commands = sceneCommands(scene, cache.zones);
  if (!commands.length) throw new Error('La escena no afecta a ninguna zona de esta instalación');
  await send(commands, source, `Escena «${scene.name}»`);
}

function publicState() {
  return {
    host: store.get('host'),
    ok: !cache.error && cache.ts > 0,
    error: cache.error,
    errorSince: cache.since,
    ts: cache.ts,
    zones: cache.zones,
    systems: cache.systems.map((s) => ({
      id: s.systemID, manufacturer: s.manufacturer ?? '', firmware: s.system_firmware ?? '', errors: s.errors ?? [],
    })),
    webserver: cache.webserver && {
      firmware: cache.webserver.ws_firmware, type: cache.webserver.ws_type,
      rssi: cache.webserver.wifi_rssi, iface: cache.webserver.interface,
    },
  };
}

// ---- Tiempo exterior (opcional) ----
// La máquina no da la temperatura de fuera. Si el usuario elige una localidad, se consulta Open-Meteo
// (servicio abierto, sin cuenta). Solo salen de casa las coordenadas aproximadas de esa localidad.

const weather = { ts: 0, data: null };
const placeConfig = () => JSON.parse(store.get('place') ?? 'null');

async function getWeather() {
  const place = placeConfig();
  if (!place) return null;
  if (weather.data && Date.now() - weather.ts < 15 * 60_000) return weather.data;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.lat}&longitude=${place.lon}&current=temperature_2m,relative_humidity_2m,weather_code`;
    const cur = (await (await fetch(url, { signal: AbortSignal.timeout(8000) })).json()).current;
    weather.data = { place: place.name, temp: cur.temperature_2m, humidity: cur.relative_humidity_2m, code: cur.weather_code };
    weather.ts = Date.now();
  } catch { /* sin internet: se conserva el último dato */ }
  return weather.data ?? { place: place.name, temp: null, humidity: null, code: null };
}

function usageSummary() {
  const days = usageByDay(store.usageRows(Date.now() - 8 * 86400e3), 7, new Date(), SAMPLE_MS / 60_000);
  return { days, powerKw: Number(store.get('power_kw')) || null, priceKwh: Number(store.get('price_kwh')) || null };
}

// ---- Tareas periódicas ----

async function tick() {
  const now = new Date();
  for (const sch of store.schedules.list()) {
    if (!isDue(sch, now, sch.lastRun)) continue;
    store.schedules.markRun(sch.id, minuteStamp(now));
    const scene = store.scenes.get(sch.sceneId);
    if (!scene) { store.log('horario', `«${sch.name}»: la escena ya no existe`); continue; }
    try { await runScene(scene, 'horario'); } catch (err) { store.log('horario', `«${sch.name}» falló: ${err.message}`); }
  }
}

// Rutinas por temperatura: saltan al cruzar el umbral, no mientras se mantiene, y como mucho cada 30 minutos.
const RULE_COOLDOWN_MS = 30 * 60_000;
const ruleState = new Map();

async function checkRules() {
  if (cache.error || !cache.zones.length) return;
  const now = new Date();
  for (const rule of store.rules.list()) {
    const zone = cache.zones.find((z) => z.key === rule.zone);
    const matches = ruleMatches(rule, zone?.temp, now);
    const prev = ruleState.get(rule.id) ?? { matched: null, fired: 0 };
    const crossed = prev.matched === false && matches;
    ruleState.set(rule.id, { ...prev, matched: matches });
    if (!crossed || Date.now() - prev.fired < RULE_COOLDOWN_MS) continue;
    ruleState.set(rule.id, { matched: true, fired: Date.now() });
    const scene = store.scenes.get(rule.sceneId);
    if (!scene) { store.log('rutina', `«${rule.name}»: la escena ya no existe`); continue; }
    try {
      await runScene(scene, 'rutina');
      store.log('rutina', `«${rule.name}»: ${zone.name} ${rule.op === 'below' ? 'bajó de' : 'subió de'} ${rule.value}°`);
    } catch (err) { store.log('rutina', `«${rule.name}» falló: ${err.message}`); }
  }
}

async function sample() {
  await refresh();
  if (!cache.error && cache.zones.length) store.addSamples(cache.zones);
}

// ---- HTTP ----

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Se esperaba JSON');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, 'Petición demasiado grande');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'JSON no válido'); }
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('No encontrado');
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
  });
  fs.createReadStream(file).pipe(res);
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

route('GET', /^\/api\/session$/, (ctx) => ({
  passwordSet: auth.passwordSet(), authed: auth.isAuthed(ctx.req), name: 'Céfiro',
}));

route('POST', /^\/api\/auth\/setup$/, async (ctx) => {
  // La primera contraseña solo puede ponerse desde la red de casa; cambiarla exige sesión.
  if (auth.passwordSet() ? !auth.isAuthed(ctx.req) : !isDirectLocal(ctx.req)) throw new HttpError(403, 'No permitido');
  const { password } = await readBody(ctx.req);
  try { auth.setPassword(password); } catch (err) { throw new HttpError(400, err.message); }
  store.log('ajustes', 'Contraseña establecida');
  ctx.headers['Set-Cookie'] = auth.startSession(ctx.req);
  return { ok: true };
});

route('POST', /^\/api\/auth\/login$/, async (ctx) => {
  const { password } = await readBody(ctx.req);
  let ok;
  try { ok = auth.checkPassword(password); } catch (err) { throw new HttpError(429, err.message); }
  if (!ok) throw new HttpError(401, 'Contraseña incorrecta');
  ctx.headers['Set-Cookie'] = auth.startSession(ctx.req);
  return { ok: true };
});

route('POST', /^\/api\/auth\/logout$/, (ctx) => {
  ctx.headers['Set-Cookie'] = auth.endSession(ctx.req);
  return { ok: true };
});

route('GET', /^\/api\/state$/, async () => {
  if (!cache.ts && !cache.error) await refresh();
  return publicState();
});

route('POST', /^\/api\/zones\/(\d{1,3}:\d{1,3})$/, async (ctx, key) => {
  const patch = await readBody(ctx.req);
  const zone = cache.zones.find((z) => z.key === key);
  if (!zone || !parseZoneKey(key)) throw new HttpError(404, 'Zona desconocida');
  let commands;
  try { commands = buildCommands(zone, patch); } catch (err) { throw new HttpError(400, err.message); }
  const what = Object.entries(patch).map(([k, v]) => `${k}=${v}`).join(', ');
  await send(commands, 'app', `${zone.name}: ${what}`);
  return publicState();
});

route('POST', /^\/api\/bulk$/, async (ctx) => {
  const { keys, on, setpoint, mode } = await readBody(ctx.req);
  let commands;
  try { commands = bulkCommands(cache.zones, keys, { on, setpoint, mode }); } catch (err) { throw new HttpError(400, err.message); }
  const who = keys === 'all' ? 'Todas las zonas' : cache.zones.filter((z) => keys.includes(z.key)).map((z) => z.name).join(', ');
  const MODE_NAMES = { 1: 'parado', 2: 'frío', 3: 'calor', 4: 'ventilación', 5: 'seco', 7: 'auto' };
  const what = [
    mode == null ? null : `modo ${MODE_NAMES[mode] ?? mode}`,
    on == null ? null : on ? 'encender' : 'apagar',
    setpoint == null ? null : `${commands.find((c) => c.setpoint != null).setpoint}°`,
  ].filter(Boolean).join(', ');
  await send(commands, 'app', `${who}: ${what}`);
  return publicState();
});

route('GET', /^\/api\/scenes$/, () => store.scenes.list());
route('POST', /^\/api\/scenes$/, async (ctx) => ({ id: store.scenes.add(validated(validateScene, await readBody(ctx.req))) }));
route('PUT', /^\/api\/scenes\/(\d+)$/, async (ctx, id) => {
  if (!store.scenes.update(id, validated(validateScene, await readBody(ctx.req)))) throw new HttpError(404, 'Escena desconocida');
  return { ok: true };
});
route('DELETE', /^\/api\/scenes\/(\d+)$/, (ctx, id) => {
  const used = (list) => list.some((s) => s.sceneId === Number(id));
  if (used(store.schedules.list()) || used(store.rules.list())) throw new HttpError(409, 'Hay horarios o rutinas que usan esta escena');
  if (!store.scenes.remove(id)) throw new HttpError(404, 'Escena desconocida');
  return { ok: true };
});
route('POST', /^\/api\/scenes\/(\d+)\/run$/, async (ctx, id) => {
  const scene = store.scenes.get(id);
  if (!scene) throw new HttpError(404, 'Escena desconocida');
  await runScene(scene, 'app');
  return publicState();
});

route('GET', /^\/api\/schedules$/, () => store.schedules.list());
route('POST', /^\/api\/schedules$/, async (ctx) => ({ id: store.schedules.add(checkedSchedule(await readBody(ctx.req))) }));
route('PUT', /^\/api\/schedules\/(\d+)$/, async (ctx, id) => {
  if (!store.schedules.update(id, checkedSchedule(await readBody(ctx.req)))) throw new HttpError(404, 'Horario desconocido');
  return { ok: true };
});
route('DELETE', /^\/api\/schedules\/(\d+)$/, (ctx, id) => {
  if (!store.schedules.remove(id)) throw new HttpError(404, 'Horario desconocido');
  return { ok: true };
});

route('GET', /^\/api\/rules$/, () => store.rules.list());
route('POST', /^\/api\/rules$/, async (ctx) => ({ id: store.rules.add(checkedRule(await readBody(ctx.req))) }));
route('PUT', /^\/api\/rules\/(\d+)$/, async (ctx, id) => {
  if (!store.rules.update(id, checkedRule(await readBody(ctx.req)))) throw new HttpError(404, 'Rutina desconocida');
  ruleState.delete(Number(id));
  return { ok: true };
});
route('DELETE', /^\/api\/rules\/(\d+)$/, (ctx, id) => {
  if (!store.rules.remove(id)) throw new HttpError(404, 'Rutina desconocida');
  return { ok: true };
});

route('GET', /^\/api\/history$/, (ctx) => {
  const zone = ctx.url.searchParams.get('zone') ?? '';
  const hours = Math.min(24 * 30, Math.max(1, Number(ctx.url.searchParams.get('hours')) || 24));
  if (!parseZoneKey(zone)) throw new HttpError(400, 'Zona no válida');
  return store.history(zone, hours);
});

route('GET', /^\/api\/log$/, () => store.recentLog());

route('GET', /^\/api\/extras$/, async () => ({ weather: await getWeather(), usage: usageSummary() }));

route('POST', /^\/api\/weather\/search$/, async (ctx) => {
  const q = String((await readBody(ctx.req)).q ?? '').trim().slice(0, 60);
  if (q.length < 2) throw new HttpError(400, 'Escribe el nombre de tu localidad');
  let json;
  try {
    const url = `https://geocoding-api.open-meteo.com/v1/search?count=6&language=es&name=${encodeURIComponent(q)}`;
    json = await (await fetch(url, { signal: AbortSignal.timeout(8000) })).json();
  } catch { throw new HttpError(502, 'No se pudo consultar el servicio del tiempo'); }
  return (json.results ?? []).map((r) => ({ name: r.name, region: [r.admin1, r.country].filter(Boolean).join(', '), lat: r.latitude, lon: r.longitude }));
});

route('POST', /^\/api\/weather$/, async (ctx) => {
  const body = await readBody(ctx.req);
  if (body.clear) store.set('place', 'null');
  else store.set('place', JSON.stringify(validated(validatePlace, body)));
  Object.assign(weather, { ts: 0, data: null });
  return { weather: await getWeather(), usage: usageSummary() };
});

route('POST', /^\/api\/usage\/config$/, async (ctx) => {
  const { powerKw, priceKwh } = await readBody(ctx.req);
  const num = (v, max) => (v === '' || v == null ? '' : Number(v) > 0 && Number(v) <= max ? Number(v) : NaN);
  const kw = num(powerKw, 50), price = num(priceKwh, 5);
  if (Number.isNaN(kw) || Number.isNaN(price)) throw new HttpError(400, 'Valores no válidos');
  store.set('power_kw', kw);
  store.set('price_kwh', price);
  return { weather: await getWeather(), usage: usageSummary() };
});

route('POST', /^\/api\/config$/, async (ctx) => {
  const host = parseDeviceHost((await readBody(ctx.req)).host);
  if (!host) throw new HttpError(400, 'Escribe una IP de tu red local, por ejemplo 192.168.1.50');
  if (!(await airzone.probe(host, 3000))) throw new HttpError(400, `En ${host} no responde ningún Airzone`);
  store.set('host', host);
  store.log('ajustes', `Máquina: ${host}`);
  await refresh();
  return publicState();
});

route('POST', /^\/api\/discover$/, async () => airzone.discover());

function validated(fn, input) {
  try { return fn(input); } catch (err) { throw new HttpError(400, err.message); }
}
function checkedRule(input) {
  const rule = validated(validateRule, input);
  if (!store.scenes.get(rule.sceneId)) throw new HttpError(400, 'La escena elegida no existe');
  return rule;
}
function checkedSchedule(input) {
  const sch = validated(validateSchedule, input);
  if (!store.scenes.get(sch.sceneId)) throw new HttpError(400, 'La escena elegida no existe');
  return sch;
}

const OPEN = /^\/api\/(session|auth\/(setup|login|logout))$/;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, url.pathname);
  }
  const ctx = { req, url, headers: {} };
  try {
    // Sin contraseña solo se atiende a la red de casa: nunca a través de un túnel o proxy.
    if (!auth.passwordSet() && !isDirectLocal(req)) {
      throw new HttpError(403, 'Céfiro no tiene contraseña y no acepta conexiones de fuera de casa. Ponle una desde la red local.');
    }
    if (auth.passwordSet() && !OPEN.test(url.pathname) && !auth.isAuthed(req)) throw new HttpError(401, 'Inicia sesión');
    for (const r of routes) {
      const m = r.method === req.method && r.pattern.exec(url.pathname);
      if (m) return json(res, 200, await r.handler(ctx, ...m.slice(1)), ctx.headers);
    }
    throw new HttpError(404, 'Ruta desconocida');
  } catch (err) {
    const status = err.status ?? 502;
    if (!err.status) console.error(err);
    json(res, status, { error: err.message }, ctx.headers);
  }
});

async function start() {
  if (!store.get('host')) {
    const found = await airzone.discover();
    if (found.length === 1) { store.set('host', found[0].host); store.log('ajustes', `Máquina encontrada: ${found[0].host}`); }
  }
  await refresh();
  setInterval(() => refresh().then(checkRules).catch(console.error), POLL_MS).unref();
  setInterval(() => tick().catch(console.error), 20_000).unref();
  setInterval(() => sample().catch(console.error), SAMPLE_MS).unref();
  sample().catch(console.error);
  server.listen(PORT, () => {
    console.log(`Céfiro escuchando en http://localhost:${PORT}  (datos en ${DATA_DIR}, máquina: ${store.get('host') ?? 'sin configurar'})`);
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); store.close(); process.exit(0); });
start();
