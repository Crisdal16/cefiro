// Reglas puras: sin red ni disco, para poder probarlas.

export const MODES = { 1: 'stop', 2: 'cool', 3: 'heat', 4: 'fan', 5: 'dry', 7: 'auto' };
export const SLEEP_VALUES = [0, 30, 60, 90];

export function zoneKey(systemID, zoneID) {
  return `${systemID}:${zoneID}`;
}

export function parseZoneKey(key) {
  const m = /^(\d{1,3}):(\d{1,3})$/.exec(String(key));
  return m ? { systemID: Number(m[1]), zoneID: Number(m[2]) } : null;
}

// La máquina da límites distintos según el modo activo.
export function limitsFor(raw, mode = raw.mode) {
  const cool = mode === 2 || mode === 5;
  const heat = mode === 3;
  const min = (cool ? raw.coolmintemp : heat ? raw.heatmintemp : undefined) ?? raw.minTemp ?? 15;
  const max = (cool ? raw.coolmaxtemp : heat ? raw.heatmaxtemp : undefined) ?? raw.maxTemp ?? 30;
  return { min, max, step: raw.temp_step || 0.5 };
}

export function clampSetpoint(value, { min, max, step }) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const snapped = Math.round(n / step) * step;
  return Math.min(max, Math.max(min, Math.round(snapped * 10) / 10));
}

export function normalizeZone(raw, masterModes) {
  const { min, max, step } = limitsFor(raw);
  const isMaster = raw.master_zoneID === undefined
    ? Array.isArray(raw.modes)
    : raw.master_zoneID === raw.zoneID;
  return {
    key: zoneKey(raw.systemID, raw.zoneID),
    systemID: raw.systemID,
    zoneID: raw.zoneID,
    name: String(raw.name ?? `Zona ${raw.zoneID}`),
    on: raw.on === 1,
    mode: raw.mode,
    modes: Array.isArray(raw.modes) ? raw.modes : (masterModes ?? []),
    isMaster,
    masterZoneID: raw.master_zoneID ?? raw.zoneID,
    setpoint: raw.setpoint,
    min, max, step,
    // Límites de cada modo, para que una escena que cambia de calor a frío ajuste bien la consigna.
    limits: { heat: limitsFor(raw, 3), cool: limitsFor(raw, 2) },
    temp: raw.roomTemp,
    humidity: raw.humidity ?? null,
    battery: raw.battery ?? null,
    coverage: raw.coverage ?? null,
    sleep: raw.sleep ?? 0,
    speed: raw.speed ?? null,
    speeds: Array.isArray(raw.speed_values) ? raw.speed_values
      : (Number.isInteger(raw.speeds) ? Array.from({ length: raw.speeds + 1 }, (_, i) => i) : []),
    demand: Boolean(raw.heat_demand || raw.cold_demand || raw.air_demand || raw.floor_demand),
    // Pide frío o calor de verdad (la ventilación sola no pone en marcha el compresor).
    compressor: Boolean(raw.heat_demand || raw.cold_demand || raw.floor_demand),
    antifreeze: raw.antifreeze === 1,
    // Dirección del aire (solo lectura: el webserver confirma la orden pero no la aplica).
    // Índice dentro de la lista de ángulos que ofrece la rejilla.
    heatAngle: raw.heatangle ?? null,
    coldAngle: raw.coldangle ?? null,
    heatAngles: Array.isArray(raw.heat_angle_values) ? raw.heat_angle_values : [],
    coldAngles: Array.isArray(raw.cold_angle_values) ? raw.cold_angle_values : [],
    fahrenheit: raw.units === 1,
    errors: Array.isArray(raw.errors) ? raw.errors : [],
  };
}

export function normalizeAll(hvac) {
  const zones = [];
  for (const sys of hvac?.systems ?? []) {
    const data = sys.data ?? [];
    const masterModes = data.find((z) => Array.isArray(z.modes))?.modes;
    for (const raw of data) zones.push(normalizeZone(raw, masterModes));
  }
  return zones;
}

// Convierte un cambio pedido por la app en órdenes para la máquina.
// Devuelve [{ systemID, zoneID, ...campos }] o lanza un Error con mensaje para el usuario.
export function buildCommands(zone, patch) {
  const own = {};
  const commands = [];
  if (patch.mode !== undefined) {
    const mode = Number(patch.mode);
    if (!zone.modes.includes(mode)) throw new Error('Ese modo no está disponible en esta instalación');
    // El modo es de todo el sistema y solo lo acepta la zona maestra.
    commands.push({ systemID: zone.systemID, zoneID: zone.masterZoneID, mode });
  }
  if (patch.on !== undefined) own.on = patch.on ? 1 : 0;
  if (patch.setpoint !== undefined) {
    const sp = clampSetpoint(patch.setpoint, zone);
    if (sp === null) throw new Error('Temperatura no válida');
    own.setpoint = sp;
  }
  if (patch.sleep !== undefined) {
    const sleep = Number(patch.sleep);
    if (!SLEEP_VALUES.includes(sleep)) throw new Error('Valor de sleep no válido');
    own.sleep = sleep;
  }
  if (patch.speed !== undefined) {
    const speed = Number(patch.speed);
    if (!zone.speeds.includes(speed)) throw new Error('Velocidad no disponible');
    own.speed = speed;
  }
  if (Object.keys(own).length) commands.push({ systemID: zone.systemID, zoneID: zone.zoneID, ...own });
  if (!commands.length) throw new Error('No hay nada que cambiar');
  return commands;
}

// Límites de consigna en el modo en que quedará la zona tras la escena.
export function limitsForTarget(zone, mode) {
  const m = mode == null ? zone.mode : Number(mode);
  if (m === 3 && zone.limits?.heat) return { ...zone.limits.heat, step: zone.step };
  if ((m === 2 || m === 5) && zone.limits?.cool) return { ...zone.limits.cool, step: zone.step };
  return zone;
}

// ¿La máquina ya refleja esta orden? Sirve para comprobar que la ha aplicado de verdad.
export function commandApplied(cmd, zones) {
  const z = zones.find((x) => x.systemID === cmd.systemID && x.zoneID === cmd.zoneID);
  if (!z) return false;
  if (cmd.on != null && z.on !== Boolean(cmd.on)) return false;
  if (cmd.setpoint != null && Math.abs(Number(z.setpoint) - cmd.setpoint) > 0.01) return false;
  if (cmd.mode != null && z.mode !== cmd.mode) return false;
  if (cmd.sleep != null && z.sleep !== cmd.sleep) return false;
  if (cmd.speed != null && z.speed !== cmd.speed) return false;
  return true;
}

// Una escena guarda { mode, sleep, zones: { '1:2' | '*': { on, setpoint } } }.
// En las zonas, '*' vale para «el resto de habitaciones» (las que no tienen regla propia).
export function sceneCommands(scene, zones) {
  const commands = [];
  if (scene.mode != null) {
    const masters = zones.filter((z) => z.isMaster && z.modes.includes(Number(scene.mode)));
    for (const m of masters) commands.push({ systemID: m.systemID, zoneID: m.zoneID, mode: Number(scene.mode) });
  }
  for (const zone of zones) {
    const rule = scene.zones?.[zone.key] ?? scene.zones?.['*'];
    if (!rule) continue;
    const cmd = {};
    if (rule.setpoint != null) {
      const sp = clampSetpoint(rule.setpoint, limitsForTarget(zone, scene.mode));
      if (sp !== null) cmd.setpoint = sp;
    }
    if (rule.on != null) cmd.on = rule.on ? 1 : 0;
    if (scene.sleep != null && rule.on !== false) cmd.sleep = scene.sleep;
    if (Object.keys(cmd).length) commands.push({ systemID: zone.systemID, zoneID: zone.zoneID, ...cmd });
  }
  return commands;
}

export function validateScene(input) {
  const name = String(input?.name ?? '').trim().slice(0, 40);
  if (!name) throw new Error('La escena necesita un nombre');
  return { name, ...validateActionBody(input) };
}

// Lo que hace una escena o una rutina: { mode, sleep, zones }.
export function validateActionBody(input) {
  const mode = input.mode == null || input.mode === '' ? null : Number(input.mode);
  if (mode !== null && !MODES[mode]) throw new Error('Modo no válido');
  const zones = {};
  for (const [key, rule] of Object.entries(input.zones ?? {})) {
    if (key !== '*' && !parseZoneKey(key)) continue;
    const on = rule?.on == null ? null : Boolean(rule.on);
    const setpoint = rule?.setpoint == null || rule.setpoint === '' ? null : Number(rule.setpoint);
    if (setpoint !== null && !(setpoint >= 5 && setpoint <= 35)) throw new Error('Temperatura fuera de rango');
    if (on !== null || setpoint !== null) zones[key] = { on, setpoint };
  }
  const sleep = input.sleep == null || input.sleep === '' ? null : Number(input.sleep);
  if (sleep !== null && !SLEEP_VALUES.includes(sleep)) throw new Error('Valor de sleep no válido');
  if (mode === null && !Object.keys(zones).length) throw new Error('No cambia nada: elige un modo o qué hacer en alguna habitación');
  if (sleep !== null && !Object.keys(zones).length) throw new Error('Elige las zonas a las que se aplica el apagado automático');
  return { mode, sleep, zones };
}

// Qué ejecuta una rutina: una escena guardada o una acción propia.
// Admite el formato antiguo { sceneId } de las rutinas creadas antes.
export function validateAction(input, legacySceneId) {
  const a = input ?? (legacySceneId != null ? { type: 'scene', sceneId: legacySceneId } : null);
  if (!a) throw new Error('Elige qué hacer');
  if (a.type === 'scene') {
    const sceneId = Number(a.sceneId);
    if (!Number.isInteger(sceneId)) throw new Error('Elige una escena');
    return { type: 'scene', sceneId };
  }
  if (a.type === 'custom') return { type: 'custom', ...validateActionBody(a) };
  throw new Error('Acción no válida');
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const YMD = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export function validateSchedule(input) {
  const name = String(input?.name ?? '').trim().slice(0, 40);
  if (!name) throw new Error('La rutina necesita un nombre');
  const time = String(input.time ?? '');
  if (!HHMM.test(time)) throw new Error('Hora no válida');
  const date = input.date ? String(input.date) : null;
  if (date !== null && !YMD.test(date)) throw new Error('Fecha no válida');
  const days = date ? [] : [...new Set((input.days ?? []).map(Number))].filter((d) => d >= 0 && d <= 6).sort((a, b) => a - b);
  if (!date && !days.length) throw new Error('Elige al menos un día, o una fecha concreta');
  const action = validateAction(input.action, input.sceneId);
  let end = null;
  if (input.end) {
    const endTime = String(input.end.time ?? '');
    if (!HHMM.test(endTime)) throw new Error('Hora de fin no válida');
    if (endTime === time) throw new Error('La hora de fin tiene que ser distinta de la de inicio');
    const then = input.end.then === 'scene' ? 'scene' : 'off';
    const sceneId = then === 'scene' ? Number(input.end.sceneId) : null;
    if (then === 'scene' && !Number.isInteger(sceneId)) throw new Error('Elige la escena del final');
    end = { time: endTime, then, sceneId };
  }
  return { name, time, days, date, action, end, enabled: input.enabled !== false };
}

// Escenas que usa una rutina (para no dejar borrar una escena en uso).
export function scenesUsedBy(item) {
  const ids = [];
  if (item.action?.type === 'scene') ids.push(item.action.sceneId);
  else if (item.sceneId != null && !item.action) ids.push(item.sceneId);
  if (item.end?.then === 'scene') ids.push(item.end.sceneId);
  return ids;
}

// Al final de una franja, se apagan las habitaciones que la rutina encendió.
export function endOffCommands(body, zones) {
  const commands = [];
  for (const zone of zones) {
    const rule = body.zones?.[zone.key] ?? body.zones?.['*'];
    if (rule?.on === true) commands.push({ systemID: zone.systemID, zoneID: zone.zoneID, on: 0 });
  }
  return commands;
}

const addDays = (ymd, n) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return minuteStamp(new Date(y, m - 1, d + n)).slice(0, 10);
};
const dowOf = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return (new Date(y, m - 1, d).getDay() + 6) % 7; };

// ¿Toca algo en este minuto? Devuelve 'start', 'end' o null.
// El fin puede caer al día siguiente (de 23:00 a 07:00). lastRun guarda la última marca ejecutada.
export function dueEvent(sch, now, lastRun) {
  if (!sch.enabled) return null;
  const stamp = minuteStamp(now);
  const today = stamp.slice(0, 10), hm = stamp.slice(11);
  const startsOn = (ymd) => (sch.date ? sch.date === ymd : (sch.days ?? []).includes(dowOf(ymd)));
  if (hm === sch.time && startsOn(today) && lastRun !== stamp) return 'start';
  if (sch.end && hm === sch.end.time && lastRun !== `${stamp}#fin`) {
    const startDay = sch.end.time > sch.time ? today : addDays(today, -1);
    if (startsOn(startDay)) return 'end';
  }
  return null;
}

// Próxima vez que la rutina hace algo (para enseñarlo en la lista). null si ya no volverá a saltar.
export function nextRun(sch, now) {
  if (!sch.enabled) return null;
  const today = minuteStamp(now).slice(0, 10), hm = minuteStamp(now).slice(11);
  if (sch.date && sch.date > addDays(today, 8)) return { at: `${sch.date} ${sch.time}`, kind: 'start' };
  const events = [];
  for (let i = 0; i <= 8; i++) {
    const day = addDays(today, i);
    const starts = sch.date ? sch.date === day : (sch.days ?? []).includes(dowOf(day));
    if (!starts) continue;
    events.push({ at: `${day} ${sch.time}`, kind: 'start' });
    if (sch.end) events.push({ at: `${sch.end.time > sch.time ? day : addDays(day, 1)} ${sch.end.time}`, kind: 'end' });
  }
  return events.filter((e) => e.at > `${today} ${hm}`).sort((a, b) => a.at.localeCompare(b.at))[0] ?? null;
}

// Pausa de todas las rutinas (vacaciones) hasta el final del día indicado, incluido.
export function isPaused(until, now) {
  return Boolean(until && YMD.test(until) && minuteStamp(now).slice(0, 10) <= until);
}

// Marca de minuto local, p. ej. '2026-11-15 07:30'.
export function minuteStamp(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`;
}

// days usa 0 = lunes … 6 = domingo.
export function isDue(schedule, now, lastRun) {
  if (!schedule.enabled) return false;
  const dow = (now.getDay() + 6) % 7;
  if (!schedule.days.includes(dow)) return false;
  const stamp = minuteStamp(now);
  return stamp.endsWith(` ${schedule.time}`) && lastRun !== stamp;
}

export function isPrivateIPv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

// Solo se aceptan equipos de la red local, para que el servidor no pueda usarse como proxy hacia fuera.
export function parseDeviceHost(input) {
  const m = /^(?:https?:\/\/)?(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{2,5}))?\/?$/.exec(String(input ?? '').trim());
  if (!m || !isPrivateIPv4(m[1])) return null;
  const port = m[2] ? Number(m[2]) : 3000;
  if (port < 1 || port > 65535) return null;
  return `${m[1]}:${port}`;
}

// Cambio en bloque: las mismas órdenes para varias zonas (o todas, con keys = 'all').
export function bulkCommands(zones, keys, change) {
  const targets = keys === 'all' ? zones : zones.filter((z) => Array.isArray(keys) && keys.includes(z.key));
  if (!targets.length) throw new Error('Elige al menos una habitación');
  if (change.on == null && change.setpoint == null && change.mode == null) throw new Error('No hay nada que cambiar');
  const commands = [];
  if (change.mode != null) {
    // El modo es de todo el sistema: se envía una vez a la zona maestra de cada sistema afectado.
    const mode = Number(change.mode);
    const systems = new Set(targets.map((z) => z.systemID));
    const masters = zones.filter((z) => z.isMaster && systems.has(z.systemID));
    if (!masters.length || masters.some((m) => !m.modes.includes(mode))) throw new Error('Ese modo no está disponible en esta instalación');
    for (const m of masters) commands.push({ systemID: m.systemID, zoneID: m.zoneID, mode });
  }
  if (change.on == null && change.setpoint == null) return commands;
  for (const zone of targets) {
    const cmd = { systemID: zone.systemID, zoneID: zone.zoneID };
    if (change.setpoint != null) {
      const sp = clampSetpoint(change.setpoint, zone);
      if (sp === null) throw new Error('Temperatura no válida');
      cmd.setpoint = sp;
    }
    if (change.on != null) cmd.on = change.on ? 1 : 0;
    commands.push(cmd);
  }
  return commands;
}

// Rutina por temperatura: cuando una zona baja o sube de un valor, se aplica una escena.
export function validateRule(input) {
  const name = String(input?.name ?? '').trim().slice(0, 40);
  if (!name) throw new Error('La rutina necesita un nombre');
  if (!parseZoneKey(input.zone)) throw new Error('Elige una habitación');
  if (input.op !== 'below' && input.op !== 'above') throw new Error('Condición no válida');
  const value = Number(input.value);
  if (!(value >= 0 && value <= 45)) throw new Error('Temperatura fuera de rango');
  const action = validateAction(input.action, input.sceneId);
  const hhmm = (v) => (v == null || v === '' ? null : String(v));
  const from = hhmm(input.from), to = hhmm(input.to);
  for (const t of [from, to]) if (t !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new Error('Hora no válida');
  if ((from === null) !== (to === null)) throw new Error('Indica las dos horas de la franja, o ninguna');
  if (from !== null && from === to) throw new Error('La franja necesita dos horas distintas');
  return { name, zone: String(input.zone), op: input.op, value, action, from, to, enabled: input.enabled !== false };
}

// ¿Se cumple ahora la condición de la rutina? La franja puede cruzar la medianoche (23:00 a 07:00).
export function ruleMatches(rule, temp, now) {
  if (!rule.enabled || temp == null) return false;
  if (rule.from && rule.to) {
    const t = minuteStamp(now).slice(-5);
    const inside = rule.from <= rule.to ? (t >= rule.from && t < rule.to) : (t >= rule.from || t < rule.to);
    if (!inside) return false;
  }
  return rule.op === 'below' ? temp < rule.value : temp > rule.value;
}

// Resultados del buscador de localidades, bien relacionados: municipio · provincia, comunidad, país.
// Solo lugares habitados; primero España y los que coinciden exactamente con lo escrito, luego por población.
export function placeResults(results, q) {
  const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const wanted = norm(q);
  const seen = new Set();
  return (results ?? [])
    .filter((r) => !r.feature_code || /^PPL/.test(r.feature_code))
    .map((r) => {
      // Provincia (admin2) solo si no repite el nombre de la comunidad, p. ej. «Murcia, Región de Murcia».
      const clean = (p) => String(p).replace(/^Provincia de /i, '').replace(/^Comunidad Autónoma de (la )?/i, '');
      const parts = [r.admin2, r.admin1, r.country].filter(Boolean).map(clean)
        .filter((p, i, arr) => arr.findIndex((x) => norm(x) === norm(p)) === i)
        .filter((p, i, arr) => !(i === 0 && arr[1] && norm(arr[1]).includes(norm(p)) && norm(p) === norm(r.name)));
      return {
        name: r.name, region: parts.join(', '), lat: r.latitude, lon: r.longitude,
        _es: r.country_code === 'ES', _exact: norm(r.name) === wanted, _pop: r.population ?? 0,
      };
    })
    .sort((a, b) => (b._es - a._es) || (b._exact - a._exact) || (b._pop - a._pop))
    .filter((p) => { const k = `${norm(p.name)}|${norm(p.region)}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 8)
    .map(({ name, region, lat, lon }) => ({ name, region, lat, lon }));
}

// Minutos con la máquina trabajando por día, a partir de las muestras del histórico.
// rows: [{ ts, demand }] (una fila por muestra; demand = 1 si alguna zona pedía frío o calor).
export function usageByDay(rows, days, now, sampleMinutes = 5) {
  const dayKey = (d) => minuteStamp(d).slice(0, 10);
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    out.push({ day: dayKey(d), minutes: 0 });
  }
  const byDay = new Map(out.map((o) => [o.day, o]));
  // Cada muestra vale el tiempo real hasta la siguiente, como mucho un intervalo: las muestras de
  // más al reiniciar no inflan la cuenta, y los huecos con el equipo apagado no suman.
  const sorted = [...rows].sort((a, b) => a.ts - b.ts);
  for (const [i, row] of sorted.entries()) {
    if (!row.demand) continue;
    const nextTs = sorted[i + 1]?.ts ?? Math.min(now.getTime(), row.ts + sampleMinutes * 60e3);
    const minutes = Math.min(sampleMinutes, Math.max(0, (nextTs - row.ts) / 60e3));
    const slot = byDay.get(dayKey(new Date(row.ts)));
    if (slot) slot.minutes += minutes;
  }
  for (const o of out) o.minutes = Math.round(o.minutes);
  return out;
}

export function validatePlace(input) {
  const name = String(input?.name ?? '').trim().slice(0, 60);
  const lat = Number(input?.lat), lon = Number(input?.lon);
  if (!name || !(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180)) throw new Error('Lugar no válido');
  // Dos decimales bastan para el tiempo y no señalan una casa concreta.
  return { name, lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100 };
}
