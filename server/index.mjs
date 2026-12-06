// Céfiro: servidor propio para controlar un sistema Airzone por su API local.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Airzone } from './airzone.mjs';
import { openStore } from './store.mjs';
import { createAuth, isDirectLocal, hostAllowed, writeAllowed, isLoopback, clientAddress } from './auth.mjs';
import {
  normalizeAll, buildCommands, sceneCommands, validateScene, validateSchedule,
  parseDeviceHost, parseZoneKey, minuteStamp, bulkCommands, validateRule, ruleMatches, usageByDay, validatePlace,
  dueEvent, nextRun, isPaused, scenesUsedBy, endOffCommands, placeResults, commandApplied,
} from './domain.mjs';
import { Salud } from './salud.mjs';

const PORT = Number(process.env.PORT ?? 8787);
const DATA_DIR = process.env.CEFIRO_DATA ?? path.join(os.homedir(), '.cefiro');
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const POLL_MS = 5_000;
const SAMPLE_MS = 5 * 60_000;

const store = openStore(DATA_DIR);
const auth = createAuth(store);
const airzone = new Airzone(() => store.get('host'));
const salud = new Salud({ memoria: JSON.parse(store.get('salud') ?? 'null') });
const guardarSalud = () => { if (salud.cambiada) { store.set('salud', JSON.stringify(salud.m)); salud.cambiada = false; } };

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
let refreshStarted = 0;

// Un sondeo que empiece después de ahora (no uno que ya estaba en marcha con datos de antes).
async function freshRefresh() {
  const since = Date.now();
  if (refreshing && refreshStarted < since) await refreshing;
  return refresh();
}

function refresh() {
  if (!refreshing) refreshStarted = Date.now();
  refreshing ??= (async () => {
    try {
      // El webserver es frágil: un fallo suelto se reintenta una vez antes de contarlo.
      const leer = () => airzone.readAll();
      const { hvac, systems, webserver } = await leer().catch(() => new Promise((r) => setTimeout(r, 600)).then(leer));
      const corte = salud.exito({ host: store.get('host'), mac: webserver?.mac });
      if (corte != null) store.log('máquina', `La máquina vuelve a responder (sin conexión ${Math.max(1, Math.round(corte / 1000))} s)`);
      Object.assign(cache, { ts: Date.now(), zones: normalizeAll(hvac), systems, webserver, error: null, since: null });
    } catch (err) {
      const host = store.get('host');
      const { mostrar, buscar } = salud.fallo(err.message, host);
      if (mostrar) {
        if (!cache.since) { cache.since = salud.desde; store.log('máquina', `Sin respuesta: ${err.message}`); }
        cache.error = err.message;
      }
      if (buscar) await buscarMaquina(host);
    } finally {
      guardarSalud();
      refreshing = null;
    }
    return cache;
  })();
  return refreshing;
}

// Si la máquina no aparece donde estaba, se busca en la red: el router puede haberle dado otra IP.
async function buscarMaquina(anterior) {
  try {
    // Primero por su MAC (instantáneo); si no, recorriendo la red (unos segundos).
    const rapida = salud.m.mac ? await airzone.findByMac(salud.m.mac) : null;
    let elegida = rapida ?? salud.elegir(await airzone.discover());
    // El barrido deja la tabla ARP al día: si el webserver tardó en contestar, ahora sí se le encuentra.
    if (!elegida && salud.m.mac) elegida = await airzone.findByMac(salud.m.mac);
    if (elegida && elegida.host !== anterior) {
      store.set('host', elegida.host);
      salud.ipCambiada(anterior, elegida.host);
      store.log('máquina', `La máquina ha cambiado de IP: ${anterior ?? 'ninguna'} → ${elegida.host}. Céfiro se ha reconectado solo.`);
    }
  } catch (err) {
    console.error('Búsqueda de la máquina:', err.message);
  }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const zoneLabel = (cmd) => cache.zones.find((z) => z.systemID === cmd.systemID && z.zoneID === cmd.zoneID)?.name ?? `zona ${cmd.zoneID}`;

// Envía las órdenes una a una. Si una falla, sigue con las demás. Después comprueba que la máquina
// las ha aplicado de verdad (este webserver a veces dice que sí y no lo hace) y repite una vez las que no.
async function send(commands, source, label) {
  const failed = [];
  for (const [i, cmd] of commands.entries()) {
    try { await airzone.write(cmd); } catch (err) { failed.push({ cmd, err }); }
    // El modo tarda en llegar de la zona maestra al resto: si detrás van consignas, se espera.
    if (cmd.mode != null && i < commands.length - 1) await sleepMs(1500);
  }
  if (failed.length === commands.length) {
    store.log(source, `${label}: la máquina no aceptó ninguna orden (${failed[0].err.message})`);
    throw failed[0].err;
  }
  await sleepMs(commands.some((c) => c.mode != null) ? 1500 : 350);
  await freshRefresh();
  const sent = commands.filter((c) => !failed.some((f) => f.cmd === c));
  let pending = cache.error ? [] : sent.filter((c) => !commandApplied(c, cache.zones));
  if (pending.length) {
    for (const cmd of pending) await airzone.write(cmd).catch(() => {});
    await sleepMs(pending.some((c) => c.mode != null) ? 1500 : 600);
    await freshRefresh();
    pending = cache.error ? [] : pending.filter((c) => !commandApplied(c, cache.zones));
  }
  const problems = [...failed.map((f) => f.cmd), ...pending];
  store.log(source, problems.length
    ? `${label} · sin aplicar en ${[...new Set(problems.map(zoneLabel))].join(', ')}`
    : label);
}

async function runScene(scene, source, label = `Escena «${scene.name}»`) {
  await refresh();
  if (cache.error) throw new Error(cache.error);
  const commands = sceneCommands(scene, cache.zones);
  if (!commands.length) throw new Error('La escena no afecta a ninguna zona de esta instalación');
  await send(commands, source, label);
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

// Las rutinas antiguas solo tenían sceneId.
const actionOf = (item) => item.action ?? { type: 'scene', sceneId: item.sceneId };

// Ejecuta lo que manda una rutina: una escena guardada o su acción propia.
async function runAction(action, source, label) {
  if (action.type === 'scene') {
    const scene = store.scenes.get(action.sceneId);
    if (!scene) throw new Error('la escena ya no existe');
    return runScene(scene, source, label ? `${label}: escena «${scene.name}»` : undefined);
  }
  await runScene({ name: label, mode: action.mode, sleep: action.sleep, zones: action.zones }, source, label);
}

// Al terminar una franja: apagar lo que la rutina encendió, o aplicar otra escena.
async function runEnd(sch, source) {
  if (sch.end.then === 'scene') return runAction({ type: 'scene', sceneId: sch.end.sceneId }, source, `«${sch.name}» (fin)`);
  const action = actionOf(sch);
  const body = action.type === 'scene' ? store.scenes.get(action.sceneId) : action;
  if (!body) throw new Error('la escena ya no existe');
  await refresh();
  if (cache.error) throw new Error(cache.error);
  const commands = endOffCommands(body, cache.zones);
  if (!commands.length) { store.log(source, `«${sch.name}» (fin): no había nada que apagar`); return; }
  await send(commands, source, `«${sch.name}» (fin): apagadas ${commands.length} habitaciones`);
}

const pausedNow = () => isPaused(store.get('pausa_hasta'), new Date());

// Se revisan todos los minutos desde la última vuelta (hasta 30): si el equipo estuvo suspendido
// o muy ocupado, la rutina de las 7:00 se ejecuta igualmente al despertar.
let lastTick = Date.now() - 60_000;
const CATCH_UP_MS = 30 * 60_000;

async function tick() {
  const nowMs = Date.now();
  const minutes = [];
  for (let t = Math.max(lastTick + 60_000, nowMs - CATCH_UP_MS); t <= nowMs; t += 60_000) minutes.push(new Date(t));
  if (!minutes.length || minuteStamp(minutes.at(-1)) !== minuteStamp(new Date(nowMs))) minutes.push(new Date(nowMs));
  lastTick = nowMs;
  for (const now of minutes) await tickAt(now);
}

async function tickAt(now) {
  const paused = pausedNow();
  for (const sch of store.schedules.list()) {
    const ev = dueEvent(sch, now, sch.lastRun);
    if (!ev) continue;
    store.schedules.markRun(sch.id, minuteStamp(now) + (ev === 'end' ? '#fin' : ''));
    if (paused) { store.log('horario', `«${sch.name}» no se ha ejecutado: rutinas en pausa`); continue; }
    try {
      if (ev === 'start') await runAction(actionOf(sch), 'horario', `«${sch.name}»`);
      else await runEnd(sch, 'horario');
    } catch (err) { store.log('horario', `«${sch.name}» falló: ${err.message}`); }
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
    // Margen de medio grado para rearmarse: una lectura que baila en 18,9 / 19,1 no la dispara una y otra vez.
    const t = zone?.temp;
    const clearlyOut = t != null && (rule.op === 'below' ? t >= rule.value + 0.5 : t <= rule.value - 0.5);
    ruleState.set(rule.id, { ...prev, matched: matches ? true : clearlyOut || prev.matched === null ? false : prev.matched });
    if (!crossed || Date.now() - prev.fired < RULE_COOLDOWN_MS) continue;
    ruleState.set(rule.id, { matched: true, fired: Date.now() });
    if (pausedNow()) continue;
    try {
      await runAction(actionOf(rule), 'rutina', `«${rule.name}»`);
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
  // ETag por fecha y tamaño: el navegador solo vuelve a descargar lo que ha cambiado.
  const st = fs.statSync(file);
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' }); return res.end(); }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'Cache-Control': 'no-cache',
    ETag: etag,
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
  const { password, current } = await readBody(ctx.req);
  // Para cambiarla hay que saber la actual: un móvil desbloqueado no basta para echar al dueño.
  if (auth.passwordSet()) {
    let ok = false;
    try { ok = await auth.checkPassword(current ?? '', loginKey(ctx.req)); } catch (err) { throw new HttpError(429, err.message); }
    if (!ok) throw new HttpError(403, 'La contraseña actual no es correcta');
  }
  try { auth.setPassword(password); } catch (err) { throw new HttpError(400, err.message); }
  store.log('ajustes', 'Contraseña establecida');
  ctx.headers['Set-Cookie'] = auth.startSession(ctx.req);
  return { ok: true };
});

route('POST', /^\/api\/auth\/login$/, async (ctx) => {
  const { password } = await readBody(ctx.req);
  let ok;
  try { ok = await auth.checkPassword(password, loginKey(ctx.req)); } catch (err) { throw new HttpError(429, err.message); }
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
  const used = (list) => list.some((s) => scenesUsedBy(s).includes(Number(id)));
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

route('GET', /^\/api\/schedules$/, () => {
  const now = new Date();
  return store.schedules.list().map((s) => ({ ...s, action: actionOf(s), next: nextRun(s, now) }));
});
route('POST', /^\/api\/schedules\/(\d+)\/run$/, async (ctx, id) => {
  const sch = store.schedules.get(id);
  if (!sch) throw new HttpError(404, 'Rutina desconocida');
  const { end } = await readBody(ctx.req);
  if (end && sch.end) await runEnd(sch, 'app');
  else await runAction(actionOf(sch), 'app', `Prueba de «${sch.name}»`);
  return publicState();
});
route('GET', /^\/api\/pause$/, () => ({ until: store.get('pausa_hasta'), paused: pausedNow() }));
route('POST', /^\/api\/pause$/, async (ctx) => {
  const { until } = await readBody(ctx.req);
  if (until && !/^\d{4}-\d{2}-\d{2}$/.test(String(until))) throw new HttpError(400, 'Fecha no válida');
  store.set('pausa_hasta', until ? String(until) : '');
  store.log('ajustes', until ? `Rutinas en pausa hasta el ${String(until).split('-').reverse().join('/')}` : 'Rutinas reanudadas');
  return { until: store.get('pausa_hasta'), paused: pausedNow() };
});
route('POST', /^\/api\/schedules$/, async (ctx) => ({ id: store.schedules.add(checkedSchedule(await readBody(ctx.req))) }));
route('PUT', /^\/api\/schedules\/(\d+)$/, async (ctx, id) => {
  if (!store.schedules.update(id, checkedSchedule(await readBody(ctx.req)))) throw new HttpError(404, 'Horario desconocido');
  return { ok: true };
});
route('DELETE', /^\/api\/schedules\/(\d+)$/, (ctx, id) => {
  if (!store.schedules.remove(id)) throw new HttpError(404, 'Horario desconocido');
  return { ok: true };
});

route('GET', /^\/api\/rules$/, () => store.rules.list().map((r) => ({ ...r, action: actionOf(r) })));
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
  // Primero se busca en España; si no aparece nada, en el resto del mundo.
  const search = async (country) => {
    const url = `https://geocoding-api.open-meteo.com/v1/search?count=20&language=es&format=json${country ? `&countryCode=${country}` : ''}&name=${encodeURIComponent(q)}`;
    return (await (await fetch(url, { signal: AbortSignal.timeout(8000) })).json()).results ?? [];
  };
  let results;
  try {
    results = await search('ES');
    if (!results.length) results = await search(null);
  } catch { throw new HttpError(502, 'No se pudo consultar el servicio del tiempo'); }
  return placeResults(results, q);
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
  if (host !== store.get('host')) {
    // Otra máquina: se olvida lo que se sabía de la anterior (su MAC incluida).
    airzone.forget();
    salud.m.mac = null;
    salud.cambiada = true;
  }
  store.set('host', host);
  store.log('ajustes', `Máquina: ${host}`);
  await freshRefresh();
  return publicState();
});

route('POST', /^\/api\/discover$/, async () => airzone.discover());
route('GET', /^\/api\/salud$/, () => ({ host: store.get('host'), ...salud.resumen({ rssi: cache.webserver?.wifi_rssi }) }));

function validated(fn, input) {
  try { return fn(input); } catch (err) { throw new HttpError(400, err.message); }
}
function checkScenes(item) {
  for (const id of scenesUsedBy(item)) if (!store.scenes.get(id)) throw new HttpError(400, 'La escena elegida no existe');
  return item;
}
const checkedRule = (input) => checkScenes(validated(validateRule, input));
const checkedSchedule = (input) => checkScenes(validated(validateSchedule, input));

// A quién se le cuentan los intentos fallidos de contraseña. La IP que dice un túnel
// (cf-connecting-ip) solo se cree si la petición viene del propio equipo, donde corre el túnel.
function loginKey(req) {
  if (isDirectLocal(req)) return 'casa';
  const fromTunnel = isLoopback(req) && req.headers['cf-connecting-ip'];
  return `fuera:${fromTunnel ? String(req.headers['cf-connecting-ip']).slice(0, 64) : clientAddress(req)}`;
}

const OPEN = /^\/api\/(session|auth\/(setup|login|logout))$/;

// Con CEFIRO_CERT y CEFIRO_KEY (certificado y clave en PEM) sirve por HTTPS: así el móvil la instala como app.
const TLS = process.env.CEFIRO_CERT && process.env.CEFIRO_KEY
  ? { cert: fs.readFileSync(process.env.CEFIRO_CERT), key: fs.readFileSync(process.env.CEFIRO_KEY) } : null;
const handler = async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!hostAllowed(req.headers.host, { passwordSet: auth.passwordSet(), machineName: os.hostname() })) {
    res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Nombre de equipo no reconocido. Entra con la IP de este equipo o con localhost.');
  }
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
    if (!writeAllowed(req)) throw new HttpError(403, 'Petición rechazada: no viene de Céfiro');
    // El vigilante de la bandeja (en este mismo equipo) consulta la salud sin sesión.
    // Solo si llega del propio equipo y sin pasar por un proxy o túnel (sin cabeceras de reenvío).
    const trayCheck = url.pathname === '/api/salud' && req.method === 'GET' && isLoopback(req) && isDirectLocal(req);
    if (auth.passwordSet() && !OPEN.test(url.pathname) && !trayCheck && !auth.isAuthed(req)) throw new HttpError(401, 'Inicia sesión');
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
};
const server = TLS ? https.createServer(TLS, handler) : http.createServer(handler);

async function start() {
  // Primero se abre la web (la app responde al momento) y después se busca la máquina.
  await new Promise((r) => server.listen(PORT, r));
  console.log(`Céfiro escuchando en ${TLS ? 'https' : 'http'}://localhost:${PORT}  (datos en ${DATA_DIR})`);
  if (!store.get('host')) {
    const found = await airzone.discover();
    if (found.length === 1) { store.set('host', found[0].host); store.log('ajustes', `Máquina encontrada: ${found[0].host}`); }
  }
  await refresh();
  setInterval(() => refresh().then(checkRules).catch(console.error), POLL_MS).unref();
  setInterval(() => tick().catch(console.error), 20_000).unref();
  setInterval(() => sample().catch(console.error), SAMPLE_MS).unref();
  sample().catch(console.error);
  console.log(`Máquina: ${store.get('host') ?? 'sin configurar'}`);
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); store.close(); process.exit(0); });
start();
