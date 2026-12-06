// Céfiro: interfaz. Sin dependencias ni compilación.

const MODE = {
  1: { name: 'Parado', cls: 'm-stop', verb: 'Parado' },
  2: { name: 'Frío', cls: 'm-cool', verb: 'Enfriando' },
  3: { name: 'Calor', cls: 'm-heat', verb: 'Calentando' },
  4: { name: 'Ventilación', cls: 'm-fan', verb: 'Ventilando' },
  5: { name: 'Seco', cls: 'm-dry', verb: 'Secando' },
  7: { name: 'Auto', cls: 'm-auto', verb: 'En automático' },
};
const DAYS = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
const DAY_NAMES = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
const POLL_MS = 4000;
const EXTRAS_MS = 10 * 60_000;

const S = {
  tab: 'inicio',
  session: null,
  state: null,
  extras: null,   // { weather, usage }
  scenes: [],
  schedules: [],
  rules: [],
  log: [],
  local: {},      // cambios optimistas por zona: { [key]: { fields, until } }
  openZone: null, // zona abierta en el panel
  routineView: 'lista',
  places: null,   // resultados de buscar localidad
  histHours: 24,  // tramo del historial en el panel de zona
};

const $ = (sel) => document.querySelector(sel);
const view = $('#view');
const dlg = $('#dlg');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n, d = 1) => (n == null ? '–' : Number(n).toFixed(d).replace('.', ','));
const modeOf = (z) => MODE[z.mode] ?? MODE[1];

const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const ICON = {
  on: svg('<path d="M12 4v8"/><path d="M7.5 7.2a7 7 0 1 0 9 0"/>'),
  off: svg('<circle cx="12" cy="12" r="8"/><path d="M6.5 6.5l11 11"/>'),
  temp: svg('<path d="M10 14.5V5a2 2 0 1 1 4 0v9.5a4 4 0 1 1-4 0z"/><path d="M12 11v6"/>'),
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>'),
  play: svg('<path d="M8 5.5v13l10-6.5z"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  next: svg('<path d="M9 6l6 6-6 6"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  moon: svg('<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>'),
};

// ---- Red ----

async function api(path, { method = 'GET', body } = {}) {
  // Toda orden va como JSON: el servidor rechaza lo demás (protección contra webs ajenas).
  if (method !== 'GET' && body === undefined) body = {};
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(method === 'GET' ? 12_000 : 45_000),
    });
  } catch {
    throw new Error('No llego a Céfiro. Comprueba que estás en la WiFi de casa.');
  }
  const data = await res.json().catch(() => ({}));
  // Sesión caducada (o contraseña puesta desde otro equipo): a la pantalla de entrada.
  if (res.status === 401 && S.session && (S.session.authed || !S.session.passwordSet)) {
    S.session = { ...S.session, passwordSet: true, authed: false }; render();
  }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

let toastTimer;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}

async function guard(fn) {
  try { return await fn(); } catch (err) { toast(err.message); return undefined; }
}

// ---- Estado ----

function zones() {
  const now = Date.now();
  return (S.state?.zones ?? []).map((z) => {
    const local = S.local[z.key];
    if (!local) return z;
    if (local.until < now) { delete S.local[z.key]; return z; }
    return { ...z, ...local.fields };
  });
}

function setLocal(key, fields) {
  S.local[key] = { fields: { ...(S.local[key]?.fields ?? {}), ...fields }, until: Date.now() + 6000 };
}

const canUse = () => S.session && (!S.session.passwordSet || S.session.authed);

// Sondeo: nunca dos a la vez, y una respuesta vieja que llega tarde no pisa a una nueva.
let pollSeq = 0, polling = false;
async function poll() {
  if (document.hidden || !canUse() || polling) return;
  polling = true;
  const seq = ++pollSeq;
  try {
    const st = await api('state');
    if (seq === pollSeq) S.state = st;
  } catch (err) {
    if (S.state) S.state = { ...S.state, ok: false, error: err.message };
  } finally { polling = false; }
  renderStatus();
  if (S.tab === 'inicio') renderView();
  if (S.openZone && dlg.open) renderZonePanel(false, true);
}
// Una orden propia invalida cualquier sondeo que estuviera en camino.
const freshState = (st) => { pollSeq++; S.state = st; };

async function loadLists() {
  [S.scenes, S.schedules, S.rules, S.log, S.pause] = await Promise.all([api('scenes'), api('schedules'), api('rules'), api('log'), api('pause')]);
}

async function loadExtras() {
  if (!canUse() || document.hidden) return;
  const extras = await api('extras').catch(() => null);
  if (extras) { S.extras = extras; if (S.tab === 'inicio') renderView(); }
}

// ---- Órdenes ----

const timers = {};
const inflight = {};
// Suelta los valores optimistas de estas zonas, salvo los que aún esperan respuesta.
const releaseLocal = (keys) => { for (const k of keys) if (!timers[`${k}:p`] && !inflight[k]) delete S.local[k]; };
function sendZone(key, fields, { debounce = 0 } = {}) {
  setLocal(key, fields);
  renderView();
  if (S.openZone === key && dlg.open) renderZonePanel(false);
  clearTimeout(timers[key]);
  const pending = { ...(timers[`${key}:p`] ?? {}), ...fields };
  timers[`${key}:p`] = pending;
  timers[key] = setTimeout(async () => {
    delete timers[`${key}:p`];
    inflight[key] = (inflight[key] ?? 0) + 1;
    try {
      freshState(await api(`zones/${key}`, { method: 'POST', body: pending }));
    } catch (err) {
      toast(err.message);
    }
    inflight[key]--;
    // Solo se suelta el valor optimista si no queda nada más pendiente para esta zona.
    if (!inflight[key] && !timers[`${key}:p`]) delete S.local[key];
    renderStatus(); renderView();
    if (S.openZone === key && dlg.open) renderZonePanel(false);
  }, debounce);
}

function stepZone(key, direction) {
  const z = zones().find((x) => x.key === key);
  if (!z) return;
  const next = Math.min(z.max, Math.max(z.min, Math.round((z.setpoint + direction * z.step) * 10) / 10));
  if (next !== z.setpoint) sendZone(key, { setpoint: next }, { debounce: 700 });
}

// ---- Piezas ----

const toggle = (act, attrs, checked, label) =>
  `<label class="switch"><input type="checkbox" data-act="${act}" ${attrs} ${checked ? 'checked' : ''} aria-label="${esc(label)}"><span></span></label>`;

const stepper = (key, z, cls = '') => `
  <div class="stepper ${cls}">
    <button class="round" data-act="step" data-key="${key}" data-d="-1" aria-label="Bajar temperatura de ${esc(z.name)}" ${z.setpoint <= z.min ? 'disabled' : ''}>−</button>
    <div class="stepper-value" aria-label="Temperatura objetivo ${fmt(z.setpoint)} grados">${fmt(z.setpoint)}°</div>
    <button class="round" data-act="step" data-key="${key}" data-d="1" aria-label="Subir temperatura de ${esc(z.name)}" ${z.setpoint >= z.max ? 'disabled' : ''}>+</button>
  </div>`;

function zoneStatus(z) {
  if (!z.on) return 'Apagada';
  if (z.mode === 1) return 'Sistema parado';
  return z.demand ? modeOf(z).verb : 'En temperatura';
}

function weatherText(code) {
  if (code == null) return '';
  if (code === 0) return 'Despejado';
  if (code <= 2) return 'Poco nuboso';
  if (code === 3) return 'Nublado';
  if (code <= 48) return 'Niebla';
  if (code <= 57) return 'Llovizna';
  if (code <= 67) return 'Lluvia';
  if (code <= 77) return 'Nieve';
  if (code <= 82) return 'Chubascos';
  if (code <= 86) return 'Nieve';
  return 'Tormenta';
}

const duration = (min) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`);

// ---- Vistas ----

function renderStatus() {
  const el = $('#status');
  if (!canUse() || !S.state) { el.textContent = ''; el.className = 'status'; return; }
  if (!S.state.host) { el.textContent = 'Sin máquina'; el.className = 'status bad'; return; }
  el.textContent = S.state.ok ? 'Conectado' : 'Sin conexión';
  el.className = `status ${S.state.ok ? 'ok' : 'bad'}`;
}

function usageCard() {
  const u = S.extras?.usage;
  if (!u) return '';
  const total = u.days.reduce((a, d) => a + d.minutes, 0);
  const today = u.days.at(-1).minutes;
  const peak = Math.max(60, ...u.days.map((d) => d.minutes));
  const kwh = u.powerKw ? (total / 60) * u.powerKw : null;
  const cost = kwh != null && u.priceKwh ? kwh * u.priceKwh : null;
  const bars = u.days.map((d, i) => {
    const date = new Date(`${d.day}T12:00:00`);
    const h = Math.round((d.minutes / peak) * 56);
    return `<g><title>${DAY_NAMES[(date.getDay() + 6) % 7]}: ${duration(d.minutes)}</title>
      <rect class="bar-bg" x="${i * 40 + 8}" y="4" width="24" height="56" rx="6"/>
      <rect class="bar" x="${i * 40 + 8}" y="${60 - h}" width="24" height="${h}" rx="6"/>
      <text x="${i * 40 + 20}" y="76" text-anchor="middle">${DAYS[(date.getDay() + 6) % 7]}</text></g>`;
  }).join('');
  return `<h1>Uso de la semana</h1>
    <section class="card">
      <div class="row">
        <div><div class="big">${duration(today)}</div><div class="muted small">en marcha hoy</div></div>
        <div class="right"><div class="big">${duration(total)}</div><div class="muted small">últimos 7 días</div></div>
      </div>
      <svg class="bars" viewBox="0 0 280 80" role="img" aria-label="Tiempo en marcha por día">${bars}</svg>
      <p class="muted small">${kwh != null
        ? `Estimación: ${fmt(kwh)} kWh${cost != null ? ` · ${fmt(cost, 2)} €` : ''} esta semana, según la potencia que has indicado.`
        : 'Para estimar el consumo, indica la potencia de tu máquina en Ajustes.'} Céfiro cuenta el tiempo desde que está encendido.</p>
    </section>`;
}

function viewInicio() {
  const zs = zones();
  if (!S.state?.host) {
    return `<div class="notice"><p><strong>Aún no hay ninguna máquina configurada.</strong></p>
      <p class="muted">Ve a Ajustes y busca tu equipo en la red.</p>
      <div><button class="btn primary" data-act="tab" data-tab="ajustes">Ir a Ajustes</button></div></div>`;
  }
  if (!zs.length) return offlineNotice(true);
  const temps = zs.map((z) => z.temp).filter((t) => t != null);
  const avg = temps.length ? temps.reduce((a, b) => a + b, 0) / temps.length : null;
  const onCount = zs.filter((z) => z.on).length;
  const master = zs.find((z) => z.isMaster) ?? zs[0];
  const w = S.extras?.weather;
  const lost = !S.state.ok ? offlineNotice(false) : '';

  return `${lost}${alertsNotice(zs)}
    <section class="hero" aria-label="Resumen de la casa">
      <div class="hero-main">
        <div class="hero-label">Dentro</div>
        <div class="hero-temp">${fmt(avg)}°</div>
        <div class="hero-sub">${onCount ? `${onCount} de ${zs.length} zonas encendidas` : 'Todo apagado'} · Modo ${esc(modeOf(master).name.toLowerCase())}</div>
      </div>
      ${w ? `<div class="hero-out">
        <div class="hero-label">Fuera · ${esc(w.place)}</div>
        <div class="hero-out-temp">${w.temp == null ? '–' : `${fmt(w.temp)}°`}</div>
        <div class="hero-sub">${esc(weatherText(w.code))}${w.humidity != null ? ` · ${esc(w.humidity)} %` : ''}</div>
      </div>` : ''}
    </section>

    <div class="quick" role="group" aria-label="Acciones para toda la casa">
      <button class="tile" data-act="all" data-on="1" ${onCount === zs.length ? 'disabled' : ''}>${ICON.on}<span>Encender todo</span></button>
      <button class="tile" data-act="all" data-on="0" ${onCount ? '' : 'disabled'}>${ICON.off}<span>Apagar todo</span></button>
      <button class="tile" data-act="open-bulk">${ICON.temp}<span>Poner temperatura</span></button>
    </div>

    <div class="house-mode">
      <div class="label">Modo de la casa</div>
      <div class="chips ${modeOf(master).cls}">${master.modes.map((m) => `<button class="chip" data-act="house-mode" data-mode="${esc(m)}" aria-pressed="${m === master.mode}">${esc(MODE[m]?.name ?? `Modo ${m}`)}</button>`).join('')}</div>
    </div>

    ${S.scenes.length ? `<h1>Escenas</h1>
      <div class="scroller">${S.scenes.map((s) => `<button class="pill" data-act="run-scene" data-id="${s.id}">${/noche/i.test(s.name) ? ICON.moon : ICON.play}<span>${esc(s.name)}</span></button>`).join('')}</div>` : ''}

    <h1>Habitaciones</h1>
    <div class="grid">
      ${zs.map((z) => `
        <article class="zone ${modeOf(z).cls} ${z.on ? 'on' : ''} ${z.on && z.demand ? 'demand' : ''}">
          <div class="zone-head">
            <button class="zone-open" data-act="open-zone" data-key="${z.key}" aria-label="Abrir ${esc(z.name)}">
              <span class="zone-name">${esc(z.name)}</span>${ICON.next}
            </button>
            ${toggle('power', `data-key="${z.key}"`, z.on, `Encender ${z.name}`)}
          </div>
          <button class="zone-body" data-act="open-zone" data-key="${z.key}" tabindex="-1" aria-hidden="true">
            <span class="zone-temp">${fmt(z.temp)}°</span>
            <span class="zone-sub">${z.humidity != null ? `${esc(z.humidity)} % humedad` : ''}${z.battery != null && z.battery < 25 ? ' · pila baja' : ''}</span>
          </button>
          ${z.on
            ? `<div class="zone-foot"><span class="zone-state">${esc(zoneStatus(z))}</span>${stepper(z.key, z, 'compact')}</div>`
            : `<div class="zone-foot"><span class="zone-state">Apagada</span><span class="muted small">Objetivo ${fmt(z.setpoint)}°</span></div>`}
        </article>`).join('')}
    </div>
    ${usageCard()}`;
}

// Avisos de la propia máquina (errores de zona o de sistema) y pilas bajas de los termostatos.
function alertsNotice(zs) {
  const errText = (e) => (typeof e === 'object' && e ? Object.values(e).join(' ') : String(e));
  const items = [];
  for (const z of zs) {
    for (const e of z.errors ?? []) items.push(`${z.name}: ${errText(e)}`);
    if (z.battery != null && z.battery < 25) items.push(`${z.name}: pila del termostato al ${z.battery} %`);
  }
  for (const sys of S.state?.systems ?? []) for (const e of sys.errors ?? []) items.push(`Sistema: ${errText(e)}`);
  if (!items.length) return '';
  return `<div class="notice warn"><p><strong>Avisos de la máquina</strong></p><ul class="small">${[...new Set(items)].map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>`;
}

function offlineNotice(empty) {
  const since = S.state?.errorSince;
  const mins = since ? Math.max(1, Math.round((Date.now() - since) / 60000)) : null;
  return `<div class="notice bad">
      <p><strong>La máquina no responde${mins ? ` desde hace ${mins} min` : ''}.</strong> ${empty ? '' : 'Se muestran los últimos datos.'}</p>
      <p class="muted small">Céfiro sigue intentándolo solo y se reconecta en cuanto vuelva. Si dura más de unos minutos, comprueba que el termostato principal tenga luz y que la WiFi de casa funcione; el webserver de Airzone a veces se reinicia.</p>
      <div><button class="btn tonal" data-act="retry">Reintentar ahora</button></div>
    </div>`;
}

// ---- Resumen en llano de lo que hace una escena o rutina ----

const p2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const dmy = (s) => s.split('-').reverse().join('/');
const listText = (arr) => (arr.length <= 1 ? arr.join('') : `${arr.slice(0, -1).join(', ')} y ${arr.at(-1)}`);

function actionSummary(b) {
  const parts = [];
  if (b?.mode != null) parts.push(`Modo ${MODE[b.mode]?.name.toLowerCase() ?? b.mode}`);
  const zs = zones();
  const rf = (k) => b?.zones?.[k] ?? b?.zones?.['*'];
  if (!zs.length && b?.zones?.['*']) {
    const r = b.zones['*'];
    parts.push(`todas las habitaciones${r.on == null ? '' : r.on ? ' encendidas' : ' apagadas'}${r.setpoint != null ? ` a ${fmt(r.setpoint)}°` : ''}`);
  } else {
    const on = [], off = [], temp = [];
    for (const z of zs) {
      const r = rf(z.key);
      if (!r) continue;
      const sp = r.setpoint != null ? ` a ${fmt(r.setpoint)}°` : '';
      if (r.on === false) off.push({ name: z.name, sp: '' });
      else if (r.on === true) on.push({ name: z.name, sp });
      else if (sp) temp.push({ name: z.name, sp });
    }
    const all = (arr) => arr.length === zs.length && zs.length > 1;
    const same = (arr) => new Set(arr.map((x) => x.sp)).size === 1;
    const txt = (arr) => listText(arr.map((x) => `${x.name}${x.sp}`));
    if (on.length) parts.push(all(on) && same(on) ? `Enciende todas${on[0].sp}` : `Enciende ${txt(on)}`);
    if (temp.length) parts.push(all(temp) && same(temp) ? `Todas${temp[0].sp}` : `Temperatura: ${txt(temp)}`);
    if (off.length) parts.push(all(off) ? 'Apaga todas' : `Apaga ${txt(off)}`);
  }
  if (b?.sleep != null) parts.push(b.sleep ? `se apagan solas a los ${b.sleep} min` : 'sin apagado automático');
  return parts.join(' · ') || 'Todavía no cambia nada';
}

const sceneSummary = (s) => actionSummary(s);

function routineActionText(item) {
  const a = item.action ?? { type: 'scene', sceneId: item.sceneId };
  if (a.type === 'scene') return `Escena «${S.scenes.find((s) => s.id === a.sceneId)?.name ?? 'borrada'}»`;
  return actionSummary(a);
}

function nextText(next) {
  if (!next) return '';
  const [day, hm] = next.at.split(' ');
  const today = ymd(new Date());
  const tomorrow = ymd(new Date(Date.now() + 86400e3));
  const when = day === today ? 'hoy' : day === tomorrow ? 'mañana' : `el ${DAY_NAMES[(new Date(`${day}T12:00`).getDay() + 6) % 7].toLowerCase()} ${dmy(day).slice(0, 5)}`;
  return `${next.kind === 'end' ? 'Termina' : 'Próxima'}: ${when} a las ${hm}`;
}

function viewEscenas() {
  return `<div class="page-head"><div><h1>Escenas</h1><p class="muted small">Deja la casa como te gusta con un solo toque.</p></div>
      <button class="btn primary" data-act="edit-scene">${ICON.plus}<span>Nueva</span></button></div>
    <div class="list">
      ${S.scenes.map((s) => `
        <div class="item">
          <button class="item-main" data-act="edit-scene" data-id="${s.id}" aria-label="Editar ${esc(s.name)}">
            <span class="item-title">${esc(s.name)}</span><span class="muted small">${esc(sceneSummary(s))}</span>
          </button>
          <button class="btn tonal" data-act="run-scene" data-id="${s.id}">${ICON.play}<span>Aplicar</span></button>
        </div>`).join('') || '<div class="empty">Todavía no hay escenas. Crea la primera con «Nueva».</div>'}
    </div>
    <p class="muted small hint">Toca una escena para cambiarla.</p>`;
}

function viewRutinas() {
  const zoneName = (key) => zones().find((z) => z.key === key)?.name ?? 'Habitación desconocida';
  const days = (d) => (d.length === 7 ? 'Todos los días' : d.length === 5 && d.every((x) => x < 5) ? 'De lunes a viernes' : d.length === 2 && d.includes(5) && d.includes(6) ? 'Fines de semana' : d.map((x) => DAYS[x]).join(' '));
  const whenText = (h) => (h.date ? `El ${dmy(h.date)}` : days(h.days));
  const range = (h) => `${h.time}${h.end ? `–${h.end.time}` : ''}`;
  const ruleText = (r) => `Si ${zoneName(r.zone)} ${r.op === 'below' ? 'baja de' : 'sube de'} ${fmt(r.value)}°${r.from ? `, entre las ${r.from} y las ${r.to}` : ''}: ${routineActionText(r)}`;
  const past = (h) => h.date && !h.next;

  const pause = S.pause?.paused
    ? `<div class="notice"><p><strong>Rutinas en pausa hasta el ${esc(dmy(S.pause.until))}, incluido.</strong> Mientras tanto no se ejecuta ninguna.</p>
        <div><button class="btn tonal" data-act="pause-off">Reanudar ya</button></div></div>`
    : `<div class="row"><span class="muted small">¿Te vas de viaje? Pausa todas las rutinas hasta tu vuelta.</span><button class="btn ghost" data-act="pause-open">Pausar</button></div>`;

  const head = `<div class="page-head"><div><h1>Rutinas</h1><p class="muted small">Se ejecutan solas, aunque el móvil esté apagado.</p></div>
      <button class="btn primary" data-act="edit-schedule">${ICON.plus}<span>Nueva</span></button></div>
    ${pause}
    <div class="segmented" role="group" aria-label="Forma de ver las rutinas">
      <button data-act="routine-view" data-v="lista" aria-pressed="${S.routineView === 'lista'}">Lista</button>
      <button data-act="routine-view" data-v="semana" aria-pressed="${S.routineView === 'semana'}">Semana</button>
    </div>`;

  if (S.routineView === 'semana') {
    const sorted = S.schedules.filter((h) => !h.date).sort((a, b) => a.time.localeCompare(b.time));
    return `${head}
      <div class="week">
        ${DAY_NAMES.map((name, i) => {
          const items = sorted.filter((h) => h.days.includes(i));
          return `<div class="week-day"><div class="week-name">${name}</div>
            <div class="week-items">${items.map((h) => `<button class="week-item ${h.enabled ? '' : 'is-off'}" data-act="edit-schedule" data-id="${h.id}" aria-label="${esc(`${range(h)} ${h.name}${h.enabled ? '' : ' (desactivada)'}`)}"><strong>${esc(range(h))}</strong><span>${esc(h.name)}</span></button>`).join('') || '<span class="muted small">Nada programado</span>'}</div></div>`;
        }).join('')}
      </div>
      <p class="muted small hint">Las rutinas desactivadas se ven atenuadas. Las de un día concreto y las de temperatura están en la lista.</p>`;
  }

  return `${head}
    <div class="section-head"><h2>A una hora</h2><button class="btn tonal" data-act="edit-schedule">${ICON.plus}<span>Añadir</span></button></div>
    <div class="list">
      ${S.schedules.map((h) => `
        <div class="item ${h.enabled && !past(h) ? '' : 'is-off'}">
          <button class="item-main" data-act="edit-schedule" data-id="${h.id}" aria-label="Editar ${esc(h.name)}">
            <span class="item-title"><span class="time">${esc(range(h))}</span> ${esc(h.name)}</span>
            <span class="muted small">${esc(whenText(h))} · ${esc(routineActionText(h))}${h.end ? ` · al terminar, ${h.end.then === 'scene' ? `escena «${esc(S.scenes.find((s) => s.id === h.end.sceneId)?.name ?? 'borrada')}»` : 'apaga lo que encendió'}` : ''}</span>
            ${h.enabled ? `<span class="small next">${past(h) ? 'Ya pasó' : esc(nextText(h.next))}</span>` : ''}
          </button>
          ${toggle('toggle-schedule', `data-id="${h.id}"`, h.enabled, `Activar ${h.name}`)}
        </div>`).join('') || '<div class="empty">Por ejemplo: encender los dormitorios a 21° en calor de 7:00 a 9:00, de lunes a viernes.</div>'}
    </div>

    <div class="section-head"><h2>Según la temperatura</h2><button class="btn tonal" data-act="edit-rule">${ICON.plus}<span>Añadir</span></button></div>
    <div class="list">
      ${S.rules.map((r) => `
        <div class="item ${r.enabled ? '' : 'is-off'}">
          <button class="item-main" data-act="edit-rule" data-id="${r.id}" aria-label="Editar ${esc(r.name)}">
            <span class="item-title">${esc(r.name)}</span><span class="muted small">${esc(ruleText(r))}</span>
          </button>
          ${toggle('toggle-rule', `data-id="${r.id}"`, r.enabled, `Activar ${r.name}`)}
        </div>`).join('') || '<div class="empty">Por ejemplo: si el salón baja de 19°, encenderlo en calor a 21°.</div>'}
    </div>
    <p class="muted small hint">Saltan cuando la habitación cruza esa temperatura, como mucho una vez cada 30 minutos.</p>

    <div class="section-head"><h2>Actividad reciente</h2></div>
    <div class="card log">
      ${S.log.slice(0, 12).map((l) => `<div><time>${new Date(l.ts).toLocaleString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</time><span>${esc(l.text)}</span></div>`).join('') || '<span class="muted">Sin actividad todavía.</span>'}
    </div>`;
}

function viewAjustes() {
  const st = S.state ?? {};
  const sys = st.systems?.[0];
  const pw = S.session.passwordSet;
  const place = S.extras?.weather?.place;
  const u = S.extras?.usage ?? {};
  return `<div class="page-head"><div><h1>Ajustes</h1></div></div>

    <div class="section-head"><h2>Máquina</h2></div>
    <div class="card">
      <dl class="kv">
        <dt>Estado</dt><dd>${st.ok ? 'Conectada' : esc(st.error ?? 'Sin conexión')}</dd>
        <dt>Dirección</dt><dd>${esc(st.host ?? 'Sin configurar')}</dd>
        ${sys ? `<dt>Equipo</dt><dd>${esc(sys.manufacturer || '–')}</dd>` : ''}
        ${st.webserver ? `<dt>Señal WiFi</dt><dd>${esc(st.webserver.rssi ?? '–')} dBm</dd>` : ''}
        <dt>Habitaciones</dt><dd>${st.zones?.length ?? 0}</dd>
      </dl>
      <details><summary>Cambiar de máquina</summary>
        <form class="field" data-form="host">
          <label for="host">Dirección IP</label>
          <div class="row"><input id="host" name="host" type="text" inputmode="decimal" autocomplete="off" placeholder="192.168.1.50" value="${esc((st.host ?? '').replace(/:3000$/, ''))}"><button class="btn tonal">Guardar</button></div>
        </form>
        <div><button class="btn tonal" data-act="discover">Buscar en mi red</button></div>
        <div id="found"></div>
      </details>
    </div>

    <div class="section-head"><h2>Tiempo exterior</h2></div>
    <div class="card">
      ${place ? `<div class="row"><p>Se muestra el tiempo de <strong>${esc(place)}</strong>.</p><button class="btn ghost" data-act="clear-place">Quitar</button></div>` : '<p class="muted">La máquina no mide la temperatura de fuera. Si indicas tu localidad, Céfiro la consulta en Open-Meteo, un servicio abierto. Solo se envían las coordenadas aproximadas de la localidad.</p>'}
      <form class="field" data-form="place">
        <label for="place">${place ? 'Cambiar de localidad' : 'Tu localidad'}</label>
        <div class="row"><input id="place" name="q" type="text" autocomplete="off" placeholder="Por ejemplo, Valencia" required minlength="2"><button class="btn tonal">Buscar</button></div>
      </form>
      ${S.places ? (S.places.length
        ? `<div class="list">${S.places.map((p, i) => `<div class="item"><div class="item-main"><span class="item-title">${esc(p.name)}</span><span class="muted small">${esc(p.region)}</span></div><button class="btn primary" data-act="use-place" data-i="${i}">Elegir</button></div>`).join('')}</div>`
        : '<p class="muted small">No he encontrado esa localidad.</p>') : ''}
    </div>

    <div class="section-head"><h2>Consumo</h2></div>
    <div class="card">
      <p class="muted">Esta instalación no informa del consumo eléctrico por la red local. Céfiro mide el tiempo que la máquina está trabajando y, si indicas su potencia, calcula una estimación.</p>
      <form class="field" data-form="usage">
        <div class="two">
          <div class="field"><label for="kw">Potencia de la máquina (kW)</label><input id="kw" name="powerKw" type="number" inputmode="decimal" min="0" max="50" step="0.1" placeholder="2,5" value="${u.powerKw ?? ''}"></div>
          <div class="field"><label for="price">Precio de la luz (€/kWh)</label><input id="price" name="priceKwh" type="number" inputmode="decimal" min="0" max="5" step="0.01" placeholder="0,15" value="${u.priceKwh ?? ''}"></div>
        </div>
        <div><button class="btn tonal">Guardar</button></div>
      </form>
    </div>

    <div class="section-head"><h2>Acceso</h2></div>
    <div class="card">
      ${pw ? '<p>Céfiro está protegido con contraseña.</p>' : '<div class="notice"><p><strong>Sin contraseña.</strong> Cualquiera conectado a tu WiFi puede usar Céfiro, y el acceso desde fuera de casa está bloqueado hasta que pongas una.</p></div>'}
      <form class="field" data-form="password">
        ${pw ? '<label for="pwc">Contraseña actual</label><input id="pwc" name="current" type="password" autocomplete="current-password" required>' : ''}
        <label for="pw">${pw ? 'Nueva contraseña' : 'Contraseña'} (mínimo 8 caracteres)</label>
        <div class="row"><input id="pw" name="password" type="password" autocomplete="new-password" minlength="8" required><button class="btn tonal">${pw ? 'Cambiar' : 'Guardar'}</button></div>
      </form>
      ${pw ? '<div><button class="btn ghost" data-act="logout">Cerrar sesión</button></div>' : ''}
    </div>

    <div class="section-head"><h2>Acerca de</h2></div>
    <div class="card small muted">
      <p>Céfiro es un proyecto independiente y de código abierto. No está afiliado a Airzone; «Airzone» es una marca de su propietario y se cita solo para indicar compatibilidad.</p>
      <p>Para controlar la climatización habla únicamente con la API local de tu máquina.</p>
    </div>`;
}

function viewLogin() {
  return `<form class="login" data-form="login">
      <img src="/icon.svg" alt="" width="84" height="84">
      <h2>Céfiro</h2>
      <div class="field"><label for="lpw">Contraseña</label><input id="lpw" name="password" type="password" autocomplete="current-password" required autofocus></div>
      <button class="btn primary">Entrar</button>
    </form>`;
}

let lastHtml = '';
function renderView() {
  let html;
  if (S.unreachable) html = `<section class="card"><h2>No llego a Céfiro</h2>
    <p class="muted">Comprueba que el ordenador de casa está encendido y que estás en la misma WiFi (o en Tailscale). Lo vuelvo a intentar solo cada pocos segundos.</p>
    <button class="btn" data-act="retry-boot">Reintentar ahora</button></section>`;
  else if (!S.session) html = '<p class="muted">Cargando…</p>';
  else if (!canUse()) html = viewLogin();
  else {
    // No se repinta mientras se escribe en un formulario de la vista.
    const active = document.activeElement;
    if (view.contains(active) && active.matches('input:not([type="checkbox"]), select')) return;
    html = { inicio: viewInicio, escenas: viewEscenas, rutinas: viewRutinas, ajustes: viewAjustes }[S.tab]();
  }
  if (html === lastHtml) return;
  lastHtml = html;
  view.innerHTML = html;
}

function render() {
  $('#tabs').hidden = !canUse();
  for (const b of document.querySelectorAll('#tabs button')) {
    if (b.dataset.tab === S.tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  renderStatus();
  renderView();
}

// ---- Paneles ----

function openPanel(html) {
  dlg.innerHTML = `<div class="dlg">${html}</div>`;
  if (!dlg.open) dlg.showModal();
}
function closePanel() { S.openZone = null; if (dlg.open) dlg.close(); }
dlg.addEventListener('close', () => { S.openZone = null; });
dlg.addEventListener('click', (e) => { if (e.target === dlg) closePanel(); });

const panelHead = (title) => `<div class="dlg-head"><h2 id="dlg-title">${esc(title)}</h2><button class="icon-btn" data-act="close" aria-label="Cerrar">${ICON.close}</button></div>`;
const panelFoot = (id, kind) => `<div class="dlg-foot">${id ? `<button type="button" class="btn danger" data-act="delete-${kind}" data-id="${id}">Borrar</button>` : '<span></span>'}<button class="btn primary">Guardar</button></div>`;

const angleText = (list, index) => (list[index] != null ? `${list[index]}°` : '–');

// fromPoll: repintado por el sondeo. Si la zona no ha cambiado no se toca nada (no se pierde el
// desplazamiento ni el foco) y, si cambia, se conserva la posición del panel.
let panelSig = '';
function renderZonePanel(withChart = true, fromPoll = false) {
  const z = zones().find((x) => x.key === S.openZone);
  if (!z) return closePanel();
  const sig = JSON.stringify(z) + S.histHours;
  if (fromPoll && sig === panelSig) return;
  panelSig = sig;
  const scroll = dlg.open ? dlg.scrollTop : 0;
  const chart = dlg.querySelector('#chart')?.innerHTML ?? '<p class="muted small">Cargando…</p>';
  const moreOpen = dlg.querySelector('#more')?.open ? 'open' : '';
  const hasAngles = z.heatAngles.length || z.coldAngles.length;
  openPanel(`${panelHead(z.name)}
    <div class="panel-top ${modeOf(z).cls}">
      <div class="label center">Temperatura objetivo</div>
      ${stepper(z.key, z)}
      <div class="facts">
        <span>Ahora <strong>${fmt(z.temp)}°</strong></span>
        ${z.humidity != null ? `<span>Humedad <strong>${esc(z.humidity)} %</strong></span>` : ''}
        <span>${esc(zoneStatus(z))}</span>
      </div>
    </div>
    <div class="row setting">
      <div><strong>${z.on ? 'Encendida' : 'Apagada'}</strong></div>
      ${toggle('power', `data-key="${z.key}"`, z.on, `Encender ${z.name}`)}
    </div>
    <div class="field">
      <div class="label">Modo <span class="muted">· igual para toda la casa</span></div>
      <div class="chips">${z.modes.map((m) => `<button class="chip" data-act="mode" data-key="${z.key}" data-mode="${esc(m)}" aria-pressed="${m === z.mode}">${esc(MODE[m]?.name ?? `Modo ${m}`)}</button>`).join('')}</div>
    </div>
    ${z.speeds.length > 1 ? `<div class="field">
      <div class="label">Velocidad del aire</div>
      <div class="chips">${z.speeds.map((v) => `<button class="chip" data-act="speed" data-key="${esc(z.key)}" data-v="${esc(v)}" aria-pressed="${v === z.speed}">${v === 0 ? 'Auto' : esc(v)}</button>`).join('')}</div>
    </div>` : ''}
    <div class="field">
      <div class="label">Apagar sola dentro de</div>
      <div class="chips">${[0, 30, 60, 90].map((v) => `<button class="chip" data-act="sleep" data-key="${z.key}" data-v="${v}" aria-pressed="${v === z.sleep}">${v ? `${v} min` : 'Nunca'}</button>`).join('')}</div>
    </div>
    <details id="more" ${moreOpen}>
      <summary>Más ajustes</summary>
      ${hasAngles ? `<div class="row setting"><div><strong>Dirección del aire</strong><div class="muted small">En calor ${angleText(z.heatAngles, z.heatAngle)} · En frío ${angleText(z.coldAngles, z.coldAngle)}</div></div></div>` : ''}
      <div class="row setting"><div><strong>Antihielo</strong><div class="muted small">${z.antifreeze ? 'Activado' : 'Desactivado'}</div></div></div>
      <p class="muted small">Estos dos ajustes se muestran, pero la máquina no deja cambiarlos por la red local: hay que hacerlo desde el termostato o la app oficial.</p>
      ${z.battery != null ? `<div class="row setting"><div><strong>Pila del termostato</strong></div><span>${esc(z.battery)} %</span></div>` : ''}
    </details>
    <div class="field">
      <div class="label">Historial</div>
      <div class="chips">${[[24, '24 h'], [168, '7 días'], [720, '30 días']].map(([h, t]) => `<button class="chip" data-act="hist" data-v="${h}" aria-pressed="${h === S.histHours}">${t}</button>`).join('')}</div>
      <div id="chart" class="${modeOf(z).cls}">${chart}</div>
    </div>`);
  dlg.scrollTop = scroll;
  if (withChart) loadChart(z.key);
}

async function loadChart(key) {
  const rows = await guard(() => api(`history?zone=${encodeURIComponent(key)}&hours=${S.histHours}`));
  const box = dlg.querySelector('#chart');
  if (!box || S.openZone !== key) return;
  box.innerHTML = chartSvg(rows ?? []);
}

function chartSvg(rows) {
  const pts = rows.filter((r) => r.temp != null);
  if (pts.length < 2) return '<p class="muted small">Aún no hay datos. Céfiro guarda una muestra cada 5 minutos mientras está encendido.</p>';
  const W = 320, H = 130, L = 30, R = 6, T = 8, B = 20;
  const vals = pts.flatMap((r) => [r.temp, r.setpoint]).filter((v) => v != null);
  const lo = Math.floor(Math.min(...vals) - 0.5), hi = Math.ceil(Math.max(...vals) + 0.5);
  const t0 = pts[0].ts, t1 = pts[pts.length - 1].ts || t0 + 1;
  const x = (ts) => L + ((ts - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / Math.max(1, hi - lo)) * (H - T - B);
  const line = (field) => pts.filter((r) => r[field] != null).map((r) => `${x(r.ts).toFixed(1)},${y(r[field]).toFixed(1)}`).join(' ');
  const hhmm = (ts) => new Date(ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Temperatura y objetivo de las últimas 24 horas">
    <line class="axis" x1="${L}" y1="${y(lo)}" x2="${W - R}" y2="${y(lo)}"/><line class="axis" x1="${L}" y1="${y(hi)}" x2="${W - R}" y2="${y(hi)}"/>
    <text x="2" y="${y(hi) + 4}">${hi}°</text><text x="2" y="${y(lo) + 3}">${lo}°</text>
    <text x="${L}" y="${H - 4}">${hhmm(t0)}</text><text x="${W - R}" y="${H - 4}" text-anchor="end">${hhmm(t1)}</text>
    <polyline class="sp" points="${line('setpoint')}"/><polyline class="temp" points="${line('temp')}"/>
  </svg><p class="muted small">Línea continua: temperatura. Discontinua: objetivo.</p>`;
}

function bulkPanel() {
  const zs = zones();
  const start = zs.find((z) => z.on)?.setpoint ?? 22;
  const lim = { min: Math.max(...zs.map((z) => z.min)), max: Math.min(...zs.map((z) => z.max)), step: zs[0]?.step ?? 0.5 };
  openPanel(`${panelHead('Poner temperatura')}
    <form class="field" data-form="bulk">
      <div class="stepper">
        <button type="button" class="round" data-act="bulk-step" data-d="-1" aria-label="Bajar temperatura">−</button>
        <div class="stepper-value" id="bulk-value" data-v="${start}" data-min="${lim.min}" data-max="${lim.max}" data-step="${lim.step}">${fmt(start)}°</div>
        <button type="button" class="round" data-act="bulk-step" data-d="1" aria-label="Subir temperatura">+</button>
      </div>
      <div class="field"><div class="row"><div class="label">¿En qué habitaciones?</div><button type="button" class="btn ghost" data-act="bulk-all">Todas / ninguna</button></div>
        <div class="chips">${zs.map((z) => `<button type="button" class="chip" data-act="press" data-zone="${z.key}" aria-pressed="true">${esc(z.name)}</button>`).join('')}</div></div>
      <div class="field"><div class="label">¿En qué modo?</div>
        <div class="chips" data-group="mode">
          <button type="button" class="chip" data-act="pick" data-v="" aria-pressed="true">El que hay</button>
          ${(zs.find((z) => z.isMaster) ?? zs[0]).modes.filter((m) => m !== 1).map((m) => `<button type="button" class="chip" data-act="pick" data-v="${m}" aria-pressed="false">${esc(MODE[m]?.name ?? m)}</button>`).join('')}
        </div></div>
      <div class="field"><div class="label">¿Y además?</div>
        <div class="chips" data-group="on">
          <button type="button" class="chip" data-act="pick" data-v="" aria-pressed="true">Solo la temperatura</button>
          <button type="button" class="chip" data-act="pick" data-v="1" aria-pressed="false">Encenderlas</button>
          <button type="button" class="chip" data-act="pick" data-v="0" aria-pressed="false">Apagarlas</button>
        </div></div>
      <div class="dlg-foot"><span></span><button class="btn primary">Aplicar</button></div>
    </form>`);
}

// ---- Editor de lo que hace una escena o una rutina ----

const SLEEP_OPTS = [['', 'No cambiar'], [0, 'Nunca'], [30, '30 min'], [60, '60 min'], [90, '90 min']];

function chipGroup(group, options, current, label) {
  const cur = String(current ?? '');
  return `<div class="chips" data-group="${esc(group)}" role="group"${label ? ` aria-label="${esc(label)}"` : ''}>${options.map(([v, text, cls, disabled]) =>
    `<button type="button" class="chip ${cls ?? ''}" data-act="pick" data-v="${esc(String(v ?? ''))}" aria-pressed="${String(String(v ?? '') === cur)}"${disabled ? ' disabled' : ''}>${esc(text)}</button>`).join('')}</div>`;
}

function zoneRow(z, rule) {
  const on = rule?.on == null ? '' : rule.on ? '1' : '0';
  return `<div class="zone-act" data-zone-row="${esc(z.key)}" data-on="${on}">
      <div class="zone-act-head"><strong>${esc(z.name)}</strong><span class="muted small">Ahora ${fmt(z.temp)}° · ${z.on ? 'encendida' : 'apagada'}</span></div>
      ${chipGroup(`on:${z.key}`, [['', 'No tocar'], ['1', 'Encender'], ['0', 'Apagar']], on, `Qué hacer en ${z.name}`)}
      <div class="mini" data-sp-row>
        <span class="muted small">Temperatura</span>
        <button type="button" class="round" data-act="sp-step" data-key="${esc(z.key)}" data-d="-1" aria-label="Bajar temperatura de ${esc(z.name)}">−</button>
        <input class="sp" name="sp:${esc(z.key)}" inputmode="decimal" placeholder="igual" value="${rule?.setpoint ?? ''}" aria-label="Temperatura de ${esc(z.name)} en grados">
        <button type="button" class="round" data-act="sp-step" data-key="${esc(z.key)}" data-d="1" aria-label="Subir temperatura de ${esc(z.name)}">+</button>
        <button type="button" class="btn ghost" data-act="sp-clear" data-key="${esc(z.key)}">No cambiarla</button>
      </div>
    </div>`;
}

function actionEditor(body = {}) {
  const zs = zones();
  const master = zs.find((z) => z.isMaster) ?? zs[0];
  const ruleFor = (k) => body.zones?.[k] ?? body.zones?.['*'] ?? null;
  if (!zs.length) return '<p class="notice">No hay conexión con la máquina, así que no puedo mostrar las habitaciones. Vuelve a intentarlo cuando Céfiro esté conectado.</p>';
  return `
    <div class="field"><div class="label">Modo de la casa</div>
      ${chipGroup('mode', [['', 'No cambiar'], ...(master?.modes ?? []).map((m) => [m, MODE[m]?.name ?? `Modo ${m}`, MODE[m]?.cls])], body.mode, 'Modo de la casa')}
      <p class="muted small">El modo es el mismo para toda la casa (calor, frío…): lo marca el termostato principal.</p></div>
    <div class="field"><div class="label">Habitaciones</div>
      <div class="chips">
        <button type="button" class="btn tonal sm" data-act="all-zones" data-v="1">Encender todas</button>
        <button type="button" class="btn tonal sm" data-act="all-zones" data-v="0">Apagar todas</button>
        <button type="button" class="btn ghost sm" data-act="all-zones" data-v="">No tocar ninguna</button>
      </div>
      <div class="mini"><span class="muted small">Misma temperatura en todas las que no se apagan:</span>
        <input class="sp" id="sp-all" inputmode="decimal" placeholder="°C" aria-label="Temperatura para todas">
        <button type="button" class="btn tonal sm" data-act="sp-all">Poner</button></div>
      ${zs.map((z) => zoneRow(z, ruleFor(z.key))).join('')}
      <p class="muted small">«No tocar» deja la habitación como esté. Si eliges temperatura sin encender, solo cambia la consigna.</p>
    </div>
    <div class="field"><div class="label">Apagarse solas al cabo de</div>
      ${chipGroup('sleep', SLEEP_OPTS, body.sleep, 'Apagado automático')}
      <p class="muted small">Se aplica a las habitaciones que la escena enciende o ajusta.</p></div>
    <div class="summary" id="act-summary" aria-live="polite">${esc(actionSummary(body))}</div>`;
}

function readActionBody(form) {
  const g = (n) => form.querySelector(`[data-group="${n}"] [aria-pressed="true"]`)?.dataset.v ?? '';
  const num = (v) => (v === '' || v == null ? null : Number(String(v).replace(',', '.')));
  const out = {};
  for (const z of zones()) {
    const on = g(`on:${z.key}`);
    const raw = form.querySelector(`[name="sp:${z.key}"]`)?.value ?? '';
    const sp = on === '0' ? null : num(raw.trim());
    if (on !== '' || sp != null) out[z.key] = { on: on === '' ? null : on === '1', setpoint: Number.isFinite(sp) ? sp : null };
  }
  return { mode: num(g('mode')), sleep: num(g('sleep')), zones: out };
}

// Muestra u oculta partes del formulario según lo elegido, y actualiza el resumen.
function syncForm(form) {
  if (!form) return;
  const g = (n) => form.querySelector(`[data-group="${n}"] [aria-pressed="true"]`)?.dataset.v;
  for (const el of form.querySelectorAll('[data-when]')) el.hidden = el.dataset.when !== g('when');
  for (const el of form.querySelectorAll('[data-src]')) el.hidden = el.dataset.src !== g('src');
  const endOpts = form.querySelector('[data-end-opts]');
  if (endOpts) endOpts.hidden = !form.elements.endTime?.value;
  if (form.elements.endScene) form.elements.endScene.hidden = g('endThen') !== 'scene';
  for (const row of form.querySelectorAll('[data-zone-row]')) row.dataset.on = g(`on:${row.dataset.zoneRow}`) ?? '';
  const sum = form.querySelector('#act-summary');
  if (sum) sum.textContent = actionSummary(readActionBody(form));
}

const sceneOptions = (selected) => S.scenes.map((s) => `<option value="${s.id}" ${s.id === selected ? 'selected' : ''}>${esc(s.name)}</option>`).join('');

// Bloque «¿Qué hace?»: acción propia o escena guardada.
function whatBlock(action, title) {
  const a = action ?? { type: 'custom', mode: null, sleep: null, zones: {} };
  const useScene = a.type === 'scene';
  return `<div class="field"><div class="label">${esc(title)}</div>
      ${chipGroup('src', [['custom', 'Elegirlo aquí'], ['scene', 'Usar una escena guardada', '', !S.scenes.length]], useScene ? 'scene' : 'custom', title)}
      <div data-src="scene" ${useScene ? '' : 'hidden'}><select name="sceneId" aria-label="Escena">${sceneOptions(a.sceneId)}</select></div>
    </div>
    <div data-src="custom" class="field" ${useScene ? 'hidden' : ''}>${actionEditor(useScene ? {} : a)}</div>`;
}

function readWhat(form, fd) {
  const src = form.querySelector('[data-group="src"] [aria-pressed="true"]')?.dataset.v;
  return src === 'scene' ? { type: 'scene', sceneId: Number(fd.get('sceneId')) } : { type: 'custom', ...readActionBody(form) };
}

const foot = (id, kind, extra = '') => `<div class="dlg-foot">${id ? `<button type="button" class="btn danger" data-act="delete-${kind}" data-id="${id}">Borrar</button>` : '<span></span>'}${extra}<button class="btn primary">Guardar</button></div>`;

function scenePanel(id) {
  const s = S.scenes.find((x) => x.id === id) ?? { name: '', mode: null, sleep: null, zones: {} };
  openPanel(`${panelHead(id ? 'Editar escena' : 'Nueva escena')}
    <form class="field" data-form="scene" data-id="${id ?? ''}">
      <div class="field"><label for="sc-name">Nombre</label><input id="sc-name" name="name" type="text" maxlength="40" required placeholder="Por ejemplo, Tarde en casa" value="${esc(s.name)}"></div>
      ${actionEditor(s)}
      ${foot(id, 'scene', id ? `<button type="button" class="btn tonal" data-act="run-scene" data-id="${id}">${ICON.play}<span>Probar</span></button>` : '')}
    </form>`);
  syncForm(dlg.querySelector('form'));
}

function schedulePanel(id) {
  const today = ymd(new Date());
  const h = S.schedules.find((x) => x.id === id)
    ?? { name: '', time: '07:00', days: [0, 1, 2, 3, 4], date: null, action: null, end: null, enabled: true };
  const action = h.action ?? (h.sceneId != null ? { type: 'scene', sceneId: h.sceneId } : null);
  openPanel(`${panelHead(id ? 'Editar rutina' : 'Nueva rutina a una hora')}
    <form class="field" data-form="schedule" data-id="${id ?? ''}">
      <div class="field"><label for="h-name">Nombre</label><input id="h-name" name="name" type="text" maxlength="40" required placeholder="Por ejemplo, Calentar al levantarse" value="${esc(h.name)}"></div>
      <div class="field"><div class="label">¿Qué días?</div>
        ${chipGroup('when', [['days', 'Días de la semana'], ['date', 'Un día concreto']], h.date ? 'date' : 'days', 'Qué días')}
        <div data-when="days" class="field" ${h.date ? 'hidden' : ''}>
          <div class="chips days">${DAYS.map((d, i) => `<button type="button" class="chip" data-act="press" data-day="${i}" aria-pressed="${h.days.includes(i)}" aria-label="${DAY_NAMES[i]}">${d}</button>`).join('')}</div>
          <div class="chips">
            <button type="button" class="btn ghost sm" data-act="days-preset" data-v="0,1,2,3,4">De lunes a viernes</button>
            <button type="button" class="btn ghost sm" data-act="days-preset" data-v="5,6">Fines de semana</button>
            <button type="button" class="btn ghost sm" data-act="days-preset" data-v="0,1,2,3,4,5,6">Todos</button>
          </div>
        </div>
        <div data-when="date" ${h.date ? '' : 'hidden'}><input type="date" name="date" value="${esc(h.date ?? today)}" min="${today}" aria-label="Fecha"></div>
      </div>
      <div class="two">
        <div class="field"><label for="h-time">Empieza a las</label><input id="h-time" name="time" type="time" required value="${esc(h.time)}"></div>
        <div class="field"><label for="h-end">Termina a las <span class="muted">· opcional</span></label><input id="h-end" name="endTime" type="time" value="${esc(h.end?.time ?? '')}"></div>
      </div>
      <div class="field" data-end-opts ${h.end ? '' : 'hidden'}><div class="label">Al terminar</div>
        ${chipGroup('endThen', [['off', 'Apagar lo que encendió'], ['scene', 'Aplicar una escena', '', !S.scenes.length]], h.end?.then ?? 'off', 'Al terminar')}
        <select name="endScene" aria-label="Escena al terminar" ${h.end?.then === 'scene' ? '' : 'hidden'}>${sceneOptions(h.end?.sceneId)}</select>
        <p class="muted small">Si la hora de fin es anterior a la de inicio (de 23:00 a 7:00), termina al día siguiente.</p>
      </div>
      ${whatBlock(action, '¿Qué hace al empezar?')}
      ${foot(id, 'schedule', id ? `<button type="button" class="btn tonal" data-act="test-schedule" data-id="${id}">${ICON.play}<span>Probar</span></button>` : '')}
    </form>`);
  syncForm(dlg.querySelector('form'));
}

function rulePanel(id) {
  const zs = zones();
  const r = S.rules.find((x) => x.id === id) ?? { name: '', zone: zs[0]?.key, op: 'below', value: 19, action: null, from: null, to: null, enabled: true };
  const action = r.action ?? (r.sceneId != null ? { type: 'scene', sceneId: r.sceneId } : null);
  openPanel(`${panelHead(id ? 'Editar rutina' : 'Nueva rutina por temperatura')}
    <form class="field" data-form="rule" data-id="${id ?? ''}">
      <div class="field"><label for="r-name">Nombre</label><input id="r-name" name="name" type="text" maxlength="40" required placeholder="Por ejemplo, Que no pase frío el salón" value="${esc(r.name)}"></div>
      <div class="field"><label for="r-zone">Cuando la habitación</label>
        <select id="r-zone" name="zone">${zs.map((z) => `<option value="${z.key}" ${z.key === r.zone ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select></div>
      <div class="two">
        <select name="op" aria-label="Condición"><option value="below" ${r.op === 'below' ? 'selected' : ''}>baje de</option><option value="above" ${r.op === 'above' ? 'selected' : ''}>suba de</option></select>
        <input name="value" type="number" inputmode="decimal" min="0" max="45" step="0.5" required value="${r.value}" aria-label="Temperatura en grados">
      </div>
      <div class="field"><div class="label">Solo entre estas horas <span class="muted">· opcional</span></div>
        <div class="two"><input name="from" type="time" value="${esc(r.from ?? '')}" aria-label="Desde"><input name="to" type="time" value="${esc(r.to ?? '')}" aria-label="Hasta"></div></div>
      ${whatBlock(action, '¿Qué hace entonces?')}
      ${foot(id, 'rule')}
    </form>`);
  syncForm(dlg.querySelector('form'));
}

function pausePanel() {
  const d = new Date(Date.now() + 7 * 86400e3);
  openPanel(`${panelHead('Pausar las rutinas')}
    <form class="field" data-form="pause">
      <p class="muted">Ninguna rutina (ni por hora ni por temperatura) se ejecutará hasta el día que elijas, incluido. Al día siguiente vuelven solas.</p>
      <div class="field"><label for="p-until">Hasta el</label><input id="p-until" name="until" type="date" required min="${ymd(new Date())}" value="${ymd(d)}"></div>
      <div class="dlg-foot"><span></span><button class="btn primary">Pausar</button></div>
    </form>`);
}

// ---- Eventos ----

async function removeItem(kind, id, question) {
  if (!confirm(question)) return;
  if (await guard(() => api(`${kind}/${id}`, { method: 'DELETE' }))) { closePanel(); await loadLists(); render(); }
}

const actions = {
  tab(el) { S.tab = el.dataset.tab; S.places = null; render(); window.scrollTo(0, 0); guard(loadLists).then(renderView); },
  close() { closePanel(); },
  async retry(el) {
    el.disabled = true; el.textContent = 'Probando…';
    await poll();
    if (S.state?.ok) toast('Conectado de nuevo');
  },
  'open-zone'(el) { S.openZone = el.dataset.key; renderZonePanel(); },
  step(el) { stepZone(el.dataset.key, Number(el.dataset.d)); },
  mode(el) { sendZone(el.dataset.key, { mode: Number(el.dataset.mode) }); },
  sleep(el) { sendZone(el.dataset.key, { sleep: Number(el.dataset.v) }); },
  speed(el) { sendZone(el.dataset.key, { speed: Number(el.dataset.v) }); },
  hist(el) { S.histHours = Number(el.dataset.v); renderZonePanel(true); },
  'retry-boot'() { boot(); },
  press(el) { el.setAttribute('aria-pressed', el.getAttribute('aria-pressed') !== 'true'); },
  pick(el) { for (const c of el.parentElement.children) c.setAttribute('aria-pressed', String(c === el)); },
  async 'house-mode'(el) {
    const mode = Number(el.dataset.mode);
    for (const z of zones()) setLocal(z.key, { mode });
    renderView();
    const st = await guard(() => api('bulk', { method: 'POST', body: { keys: 'all', mode } }));
    releaseLocal(zones().map((z) => z.key));
    if (st) { freshState(st); toast(`Modo ${MODE[mode]?.name.toLowerCase() ?? mode}`); }
    render();
  },
  'routine-view'(el) { S.routineView = el.dataset.v; renderView(); },
  async all(el) {
    const on = el.dataset.on === '1';
    for (const z of zones()) setLocal(z.key, { on });
    renderView();
    const st = await guard(() => api('bulk', { method: 'POST', body: { keys: 'all', on } }));
    releaseLocal(zones().map((z) => z.key));
    if (st) { freshState(st); toast(on ? 'Todo encendido' : 'Todo apagado'); }
    render();
  },
  async 'run-scene'(el) {
    el.disabled = true;
    const st = await guard(() => api(`scenes/${el.dataset.id}/run`, { method: 'POST', body: {} }));
    el.disabled = false;
    if (st) { freshState(st); toast('Escena aplicada'); }
    render();
  },
  'edit-scene'(el) { scenePanel(el.dataset.id ? Number(el.dataset.id) : null); },
  'edit-schedule'(el) { schedulePanel(el.dataset.id ? Number(el.dataset.id) : null); },
  'edit-rule'(el) { rulePanel(el.dataset.id ? Number(el.dataset.id) : null); },
  'open-bulk'() { bulkPanel(); },
  'bulk-step'(el) {
    const v = $('#bulk-value');
    const d = v.dataset;
    const next = Math.min(Number(d.max), Math.max(Number(d.min), Math.round((Number(d.v) + Number(el.dataset.d) * Number(d.step)) * 10) / 10));
    d.v = next; v.textContent = `${fmt(next)}°`;
  },
  'bulk-all'() {
    const chips = [...dlg.querySelectorAll('[data-zone]')];
    const all = chips.every((c) => c.getAttribute('aria-pressed') === 'true');
    for (const c of chips) c.setAttribute('aria-pressed', String(!all));
  },
  'sp-step'(el) {
    const z = zones().find((x) => x.key === el.dataset.key);
    const input = dlg.querySelector(`[name="sp:${el.dataset.key}"]`);
    if (!z || !input) return;
    const cur = Number(String(input.value).replace(',', '.'));
    const base = input.value === '' || !Number.isFinite(cur) ? (z.setpoint ?? 21) : cur + Number(el.dataset.d) * (z.step || 0.5);
    input.value = String(Math.min(30, Math.max(15, Math.round(base * 10) / 10)));
  },
  'sp-clear'(el) { const i = dlg.querySelector(`[name="sp:${el.dataset.key}"]`); if (i) i.value = ''; },
  'sp-all'() {
    const v = dlg.querySelector('#sp-all')?.value.trim();
    if (!v) return;
    for (const row of dlg.querySelectorAll('[data-zone-row]')) {
      if (row.dataset.on === '0') continue;
      const i = row.querySelector('input.sp');
      if (i) i.value = v.replace(',', '.');
    }
  },
  'all-zones'(el) {
    for (const group of dlg.querySelectorAll('[data-group^="on:"]')) {
      for (const c of group.children) c.setAttribute('aria-pressed', String(c.dataset.v === el.dataset.v));
    }
  },
  'days-preset'(el) {
    const want = el.dataset.v.split(',');
    for (const b of dlg.querySelectorAll('[data-day]')) b.setAttribute('aria-pressed', String(want.includes(b.dataset.day)));
  },
  async 'test-schedule'(el) {
    el.disabled = true;
    const st = await guard(() => api(`schedules/${el.dataset.id}/run`, { method: 'POST', body: {} }));
    el.disabled = false;
    if (st) { S.state = st; toast('Rutina probada: revisa las habitaciones'); render(); }
  },
  'pause-open'() { pausePanel(); },
  async 'pause-off'() {
    const p = await guard(() => api('pause', { method: 'POST', body: { until: null } }));
    if (p) { S.pause = p; toast('Rutinas reanudadas'); await loadLists(); render(); }
  },
  'delete-scene'(el) { removeItem('scenes', el.dataset.id, '¿Borrar esta escena?'); },
  'delete-schedule'(el) { removeItem('schedules', el.dataset.id, '¿Borrar esta rutina?'); },
  'delete-rule'(el) { removeItem('rules', el.dataset.id, '¿Borrar esta rutina?'); },
  async discover(el) {
    el.disabled = true; el.textContent = 'Buscando…';
    const found = await guard(() => api('discover', { method: 'POST', body: {} }));
    el.disabled = false; el.textContent = 'Buscar en mi red';
    const box = $('#found');
    if (!box || !found) return;
    box.innerHTML = found.length
      ? `<div class="list">${found.map((f) => `<div class="item"><div class="item-main"><span class="item-title">${esc(f.host)}</span><span class="muted small">${esc(f.type)} ${esc(f.firmware)}</span></div><button class="btn primary" data-act="use-host" data-host="${esc(f.host)}">Usar</button></div>`).join('')}</div>`
      : '<p class="muted small">No he encontrado ningún equipo en esta red.</p>';
  },
  async 'use-host'(el) { await saveHost(el.dataset.host); },
  async 'use-place'(el) {
    const p = S.places?.[Number(el.dataset.i)];
    const extras = p && await guard(() => api('weather', { method: 'POST', body: { name: p.name, lat: p.lat, lon: p.lon } }));
    if (extras) { S.extras = extras; S.places = null; toast('Localidad guardada'); document.activeElement?.blur(); render(); }
  },
  async 'clear-place'() {
    const extras = await guard(() => api('weather', { method: 'POST', body: { clear: true } }));
    if (extras) { S.extras = extras; S.places = null; render(); }
  },
  async logout() { await guard(() => api('auth/logout', { method: 'POST', body: {} })); await boot(); },
};

async function saveHost(host) {
  const st = await guard(() => api('config', { method: 'POST', body: { host } }));
  if (st) { S.state = st; toast('Máquina guardada'); document.activeElement?.blur(); render(); }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'INPUT') return;
  actions[el.dataset.act]?.(el);
  if (dlg.open) syncForm(dlg.querySelector('form'));
});
dlg.addEventListener('input', () => syncForm(dlg.querySelector('form')));

document.addEventListener('change', async (e) => {
  const el = e.target;
  const act = el.dataset?.act;
  if (act === 'power') {
    el.blur();
    return sendZone(el.dataset.key, { on: el.checked });
  }
  const kind = { 'toggle-schedule': 'schedules', 'toggle-rule': 'rules' }[act];
  if (!kind) return;
  el.blur();
  const item = S[kind].find((x) => x.id === Number(el.dataset.id));
  if (!item) return;
  const { id, lastRun, ...data } = item;
  await guard(() => api(`${kind}/${id}`, { method: 'PUT', body: { ...data, enabled: el.checked } }));
  await guard(loadLists);
  renderView();
});

async function saveItem(kind, form, body) {
  const id = form.dataset.id;
  if (await guard(() => api(id ? `${kind}/${id}` : kind, { method: id ? 'PUT' : 'POST', body }))) { closePanel(); await loadLists(); render(); }
}

const forms = {
  async login(fd) {
    if (await guard(() => api('auth/login', { method: 'POST', body: { password: fd.get('password') } }))) await boot();
  },
  async password(fd) {
    if (await guard(() => api('auth/setup', { method: 'POST', body: { password: fd.get('password'), current: fd.get('current') ?? undefined } }))) {
      toast('Contraseña guardada'); document.activeElement?.blur(); await boot();
    }
  },
  async host(fd) { await saveHost(fd.get('host')); },
  async place(fd) {
    const found = await guard(() => api('weather/search', { method: 'POST', body: { q: fd.get('q') } }));
    if (found) { S.places = found; document.activeElement?.blur(); renderView(); }
  },
  async usage(fd) {
    const extras = await guard(() => api('usage/config', { method: 'POST', body: { powerKw: fd.get('powerKw'), priceKwh: fd.get('priceKwh') } }));
    if (extras) { S.extras = extras; toast('Guardado'); document.activeElement?.blur(); render(); }
  },
  async bulk(fd, form) {
    const keys = [...form.querySelectorAll('[data-zone][aria-pressed="true"]')].map((c) => c.dataset.zone);
    const pick = form.querySelector('[data-group="on"] [aria-pressed="true"]').dataset.v;
    const mode = form.querySelector('[data-group="mode"] [aria-pressed="true"]').dataset.v;
    const body = { keys, setpoint: Number($('#bulk-value').dataset.v), on: pick === '' ? undefined : pick === '1', mode: mode === '' ? undefined : Number(mode) };
    const st = await guard(() => api('bulk', { method: 'POST', body }));
    if (st) { freshState(st); for (const k of keys) if (!timers[`${k}:p`] && !inflight[k]) delete S.local[k]; closePanel(); toast('Temperatura aplicada'); render(); }
  },
  async scene(fd, form) {
    await saveItem('scenes', form, { name: fd.get('name'), ...readActionBody(form) });
  },
  async schedule(fd, form) {
    const g = (n) => form.querySelector(`[data-group="${n}"] [aria-pressed="true"]`)?.dataset.v;
    const byDate = g('when') === 'date';
    const days = [...form.querySelectorAll('[data-day][aria-pressed="true"]')].map((b) => Number(b.dataset.day));
    const endTime = fd.get('endTime');
    const then = g('endThen') ?? 'off';
    const prev = S.schedules.find((x) => x.id === Number(form.dataset.id));
    await saveItem('schedules', form, {
      name: fd.get('name'), time: fd.get('time'),
      days: byDate ? [] : days, date: byDate ? fd.get('date') : null,
      action: readWhat(form, fd),
      end: endTime ? { time: endTime, then, sceneId: then === 'scene' ? Number(fd.get('endScene')) : null } : null,
      enabled: prev?.enabled ?? true,
    });
  },
  async rule(fd, form) {
    const prev = S.rules.find((x) => x.id === Number(form.dataset.id));
    await saveItem('rules', form, {
      name: fd.get('name'), zone: fd.get('zone'), op: fd.get('op'), value: Number(fd.get('value')), action: readWhat(form, fd),
      from: fd.get('from') || null, to: fd.get('to') || null, enabled: prev?.enabled ?? true,
    });
  },
  async pause(fd) {
    const p = await guard(() => api('pause', { method: 'POST', body: { until: fd.get('until') } }));
    if (p) { S.pause = p; closePanel(); toast(`Rutinas en pausa hasta el ${dmy(p.until)}`); await loadLists(); render(); }
  },
};

document.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  forms[form.dataset.form]?.(new FormData(form), form);
});

document.addEventListener('visibilitychange', () => { if (!document.hidden) { if (S.unreachable) boot(); else poll(); } });

// ---- Arranque ----

// Si Céfiro no contesta al abrir la app (el móvil aún no ha cogido la WiFi), no se da nada por
// supuesto: se avisa y se reintenta solo cada pocos segundos y al volver a la app.
let bootRetry;
async function boot() {
  clearTimeout(bootRetry);
  try {
    S.session = await api('session');
    S.unreachable = false;
  } catch {
    S.session = null;
    S.unreachable = true;
    render();
    bootRetry = setTimeout(boot, 5000);
    return;
  }
  if (canUse()) {
    S.state = await guard(() => api('state'));
    await guard(loadLists);
    S.extras = await api('extras').catch(() => null);
  }
  render();
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
boot();
setInterval(poll, POLL_MS);
setInterval(loadExtras, EXTRAS_MS);
