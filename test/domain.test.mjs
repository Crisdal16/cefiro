import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampSetpoint, normalizeAll, buildCommands, sceneCommands, validateScene, validateSchedule,
  isDue, minuteStamp, parseDeviceHost, isPrivateIPv4, bulkCommands, validateRule, ruleMatches, usageByDay, validatePlace,
  dueEvent, nextRun, isPaused, endOffCommands, limitsForTarget, scenesUsedBy, placeResults, commandApplied,
} from '../server/domain.mjs';
import { hashPassword, verifyPassword, isDirectLocal } from '../server/auth.mjs';

// Forma real de la respuesta de un webserver Airzone (dos zonas, la 1 es la maestra).
const hvac = {
  systems: [{
    data: [
      { systemID: 1, zoneID: 1, name: 'Salón', on: 0, setpoint: 26, roomTemp: 23.1, humidity: 48, mode: 3, modes: [1, 4, 2, 3, 5],
        master_zoneID: 1, heatmintemp: 15, heatmaxtemp: 30, coolmintemp: 18, coolmaxtemp: 30, minTemp: 15, maxTemp: 30, temp_step: 0.5, sleep: 0, heat_demand: 0, errors: [],
        heatangle: 0, coldangle: 0, heat_angle_values: [90, 50, 45, 40], cold_angle_values: [90, 50, 45, 40] },
      { systemID: 1, zoneID: 2, name: 'Dormitorio', on: 1, setpoint: 21, roomTemp: 19.5, humidity: 57, battery: 68, mode: 3,
        master_zoneID: 1, heatmintemp: 15, heatmaxtemp: 30, minTemp: 15, maxTemp: 30, temp_step: 0.5, sleep: 0, heat_demand: 1, errors: [] },
    ],
  }],
};
const zones = normalizeAll(hvac);
const [salon, carlos] = zones;

test('normaliza las zonas y hereda los modos de la maestra', () => {
  assert.equal(zones.length, 2);
  assert.equal(salon.key, '1:1');
  assert.equal(salon.isMaster, true);
  assert.equal(carlos.isMaster, false);
  assert.deepEqual(carlos.modes, [1, 4, 2, 3, 5]);
  assert.equal(carlos.on, true);
  assert.equal(carlos.demand, true);
  assert.equal(carlos.battery, 68);
});

test('la consigna se ajusta al paso y a los límites', () => {
  const lim = { min: 15, max: 30, step: 0.5 };
  assert.equal(clampSetpoint(22.3, lim), 22.5);
  assert.equal(clampSetpoint(99, lim), 30);
  assert.equal(clampSetpoint(-4, lim), 15);
  assert.equal(clampSetpoint('abc', lim), null);
});

test('los límites dependen del modo activo', () => {
  const cooling = normalizeAll({ systems: [{ data: [{ ...hvac.systems[0].data[0], mode: 2 }] }] })[0];
  assert.equal(cooling.min, 18);
});

test('una orden de zona produce el cuerpo que espera la máquina', () => {
  assert.deepEqual(buildCommands(carlos, { on: false, setpoint: 22.2 }), [{ systemID: 1, zoneID: 2, on: 0, setpoint: 22 }]);
});

test('el cambio de modo se envía a la zona maestra', () => {
  assert.deepEqual(buildCommands(carlos, { mode: 2 }), [{ systemID: 1, zoneID: 1, mode: 2 }]);
  assert.throws(() => buildCommands(carlos, { mode: 7 }), /no está disponible/);
});

test('se rechazan valores fuera de lo permitido', () => {
  assert.throws(() => buildCommands(carlos, { sleep: 45 }));
  assert.throws(() => buildCommands(carlos, { speed: 2 }));
  assert.throws(() => buildCommands(carlos, {}));
});

test('una escena con comodín afecta a todas las zonas', () => {
  const cmds = sceneCommands({ mode: null, zones: { '*': { on: false, setpoint: null } } }, zones);
  assert.deepEqual(cmds, [{ systemID: 1, zoneID: 1, on: 0 }, { systemID: 1, zoneID: 2, on: 0 }]);
});

test('una escena por zonas cambia primero el modo y solo toca las zonas indicadas', () => {
  const cmds = sceneCommands({ mode: 2, zones: { '1:2': { on: true, setpoint: 24 } } }, zones);
  assert.deepEqual(cmds, [{ systemID: 1, zoneID: 1, mode: 2 }, { systemID: 1, zoneID: 2, setpoint: 24, on: 1 }]);
});

test('validación de escenas', () => {
  assert.throws(() => validateScene({ name: '', zones: {} }));
  assert.throws(() => validateScene({ name: 'x', zones: {} }), /no cambia nada/i);
  assert.throws(() => validateScene({ name: 'x', zones: { '1:1': { setpoint: 80 } } }));
  assert.deepEqual(validateScene({ name: ' Noche ', mode: '', zones: { '1:2': { on: true, setpoint: '21.5' }, basura: { on: true } } }),
    { name: 'Noche', mode: null, sleep: null, zones: { '1:2': { on: true, setpoint: 21.5 } } });
});

test('validación de horarios', () => {
  assert.throws(() => validateSchedule({ name: 'x', time: '25:00', days: [0], sceneId: 1 }));
  assert.throws(() => validateSchedule({ name: 'x', time: '07:00', days: [], sceneId: 1 }));
  // Formato antiguo (solo escena): se convierte en acción de tipo escena.
  assert.deepEqual(validateSchedule({ name: 'Mañana', time: '07:30', days: [4, 0, 0, 9], sceneId: '2' }),
    { name: 'Mañana', time: '07:30', days: [0, 4], date: null, action: { type: 'scene', sceneId: 2 }, end: null, enabled: true });
});

test('rutina con acción propia: modo, habitaciones, temperatura y franja con apagado al final', () => {
  const sch = validateSchedule({
    name: 'Calentar dormitorios', time: '07:00', days: [0, 1, 2, 3, 4],
    action: { type: 'custom', mode: 3, sleep: null, zones: { '1:2': { on: true, setpoint: 21 }, '*': { on: false } } },
    end: { time: '09:00', then: 'off' },
  });
  assert.equal(sch.action.mode, 3);
  assert.deepEqual(sch.action.zones['*'], { on: false, setpoint: null });
  assert.deepEqual(sch.end, { time: '09:00', then: 'off', sceneId: null });
  assert.throws(() => validateSchedule({ ...sch, end: { time: '07:00' } }), /distinta/);
  assert.throws(() => validateSchedule({ ...sch, action: { type: 'custom', zones: {} } }), /No cambia nada/);
  // Al final se apagan solo las habitaciones que se encendieron.
  assert.deepEqual(endOffCommands(sch.action, zones), [{ systemID: 1, zoneID: 2, on: 0 }]);
});

test('una fecha concreta sustituye a los días de la semana', () => {
  const sch = validateSchedule({ name: 'Nochebuena', time: '18:00', date: '2026-12-24', action: { type: 'scene', sceneId: 1 } });
  assert.deepEqual(sch.days, []);
  assert.equal(dueEvent(sch, new Date(2026, 11, 24, 18, 0), null), 'start');
  assert.equal(dueEvent(sch, new Date(2026, 11, 31, 18, 0), null), null);
  assert.throws(() => validateSchedule({ ...sch, date: '2026-13-01' }), /Fecha/);
});

test('franja que cruza la medianoche: el fin cae al día siguiente', () => {
  const sch = { enabled: true, time: '23:00', days: [4], end: { time: '07:00', then: 'off' } }; // viernes
  const friday = new Date(2026, 10, 20, 23, 0);
  const saturday = new Date(2026, 10, 21, 7, 0);
  assert.equal(dueEvent(sch, friday, null), 'start');
  assert.equal(dueEvent(sch, saturday, null), 'end');
  assert.equal(dueEvent(sch, saturday, `${minuteStamp(saturday)}#fin`), null);
  assert.equal(dueEvent(sch, new Date(2026, 10, 20, 7, 0), null), null); // el viernes a las 7 no hay fin: empezó el jueves no
  assert.deepEqual(nextRun(sch, new Date(2026, 10, 20, 23, 30)), { at: '2026-11-21 07:00', kind: 'end' });
});

test('pausa de vacaciones hasta el día indicado, incluido', () => {
  assert.equal(isPaused('2026-12-10', new Date(2026, 11, 10, 23, 59)), true);
  assert.equal(isPaused('2026-12-10', new Date(2026, 11, 11, 0, 0)), false);
  assert.equal(isPaused('', new Date()), false);
});

test('al cambiar de modo en la escena, la consigna se ajusta a los límites del modo nuevo', () => {
  // El salón está en calor; en frío su mínimo es 18°: una escena de frío a 16° se queda en 18°.
  const cmds = sceneCommands({ mode: 2, zones: { '1:1': { on: true, setpoint: 16 } } }, zones);
  assert.deepEqual(cmds[1], { systemID: 1, zoneID: 1, setpoint: 18, on: 1 });
  assert.equal(limitsForTarget(salon, 3).min, 15);
});

test('buscador de localidades: España primero y municipio, provincia, comunidad y país bien relacionados', () => {
  const raw = [
    { name: 'Murcia', admin1: 'Bisayas Occidentales', country: 'Filipinas', country_code: 'PH', feature_code: 'PPL', population: 9000, latitude: 10.6, longitude: 123 },
    { name: 'Murcia', admin2: 'Provincia de Murcia', admin1: 'Región de Murcia', country: 'España', country_code: 'ES', feature_code: 'PPLA', population: 450000, latitude: 37.987, longitude: -1.13 },
    { name: 'Alcantarilla', admin2: 'Provincia de Murcia', admin1: 'Región de Murcia', country: 'España', country_code: 'ES', feature_code: 'PPLA3', population: 42000, latitude: 37.97, longitude: -1.21 },
    { name: 'Murcia', admin1: 'Región de Murcia', country: 'España', country_code: 'ES', feature_code: 'ADM1', latitude: 38, longitude: -1.5 },
  ];
  const out = placeResults(raw, 'murcia');
  assert.deepEqual(out[0], { name: 'Murcia', region: 'Región de Murcia, España', lat: 37.987, lon: -1.13 });
  assert.equal(out[1].region, 'Murcia, Región de Murcia, España');
  assert.equal(out.at(-1).region, 'Bisayas Occidentales, Filipinas');
  assert.equal(out.length, 3); // la comunidad autónoma (ADM1) no es una localidad
});

test('las rutinas por temperatura aceptan una acción propia y el formato antiguo', () => {
  const base = { name: 'Frío', zone: '1:1', op: 'below', value: 19 };
  assert.deepEqual(validateRule({ ...base, sceneId: 3 }).action, { type: 'scene', sceneId: 3 });
  assert.equal(validateRule({ ...base, action: { type: 'custom', mode: 3, zones: { '1:1': { on: true, setpoint: 21 } } } }).action.mode, 3);
  assert.deepEqual(scenesUsedBy({ action: { type: 'custom' }, end: { then: 'scene', sceneId: 4 } }), [4]);
});

test('un horario salta una sola vez en su minuto y su día', () => {
  const sch = { enabled: true, time: '07:30', days: [0] }; // lunes
  const monday = new Date(2026, 10, 16, 7, 30, 20);
  assert.equal(isDue(sch, monday, null), true);
  assert.equal(isDue(sch, monday, minuteStamp(monday)), false);
  assert.equal(isDue(sch, new Date(2026, 10, 16, 7, 31), null), false);
  assert.equal(isDue(sch, new Date(2026, 10, 17, 7, 30), null), false); // martes
  assert.equal(isDue({ ...sch, enabled: false }, monday, null), false);
});

test('solo se aceptan máquinas de la red local', () => {
  assert.equal(parseDeviceHost('192.168.1.50'), '192.168.1.50:3000');
  assert.equal(parseDeviceHost('http://10.0.0.4:3000/'), '10.0.0.4:3000');
  assert.equal(parseDeviceHost('8.8.8.8'), null);
  assert.equal(parseDeviceHost('evil.example.com'), null);
  assert.equal(parseDeviceHost('192.168.1.999'), null);
  assert.equal(isPrivateIPv4('172.32.0.1'), false);
});

test('contraseñas: se verifican y no se guardan en claro', () => {
  const stored = hashPassword('una-clave-larga');
  assert.ok(!stored.includes('una-clave-larga'));
  assert.equal(verifyPassword('una-clave-larga', stored), true);
  assert.equal(verifyPassword('otra', stored), false);
  assert.equal(verifyPassword('x', null), false);
});

test('una petición que llega por proxy o túnel no cuenta como local', () => {
  const req = (addr, headers = {}) => ({ socket: { remoteAddress: addr }, headers });
  assert.equal(isDirectLocal(req('192.168.1.20')), true);
  assert.equal(isDirectLocal(req('::ffff:127.0.0.1')), true);
  assert.equal(isDirectLocal(req('127.0.0.1', { 'cf-connecting-ip': '1.2.3.4' })), false);
  assert.equal(isDirectLocal(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4' })), false);
  assert.equal(isDirectLocal(req('83.44.1.2')), false);
});

test('temperatura en bloque: a todas o solo a las elegidas', () => {
  assert.deepEqual(bulkCommands(zones, 'all', { setpoint: 21.2 }),
    [{ systemID: 1, zoneID: 1, setpoint: 21 }, { systemID: 1, zoneID: 2, setpoint: 21 }]);
  assert.deepEqual(bulkCommands(zones, ['1:2'], { setpoint: 24, on: true }), [{ systemID: 1, zoneID: 2, setpoint: 24, on: 1 }]);
  assert.deepEqual(bulkCommands(zones, 'all', { on: true }), [{ systemID: 1, zoneID: 1, on: 1 }, { systemID: 1, zoneID: 2, on: 1 }]);
  assert.throws(() => bulkCommands(zones, [], { on: true }), /al menos una/);
  assert.throws(() => bulkCommands(zones, 'all', {}));
});

test('el sleep de una escena se aplica a sus zonas, salvo a las que apaga', () => {
  const cmds = sceneCommands({ mode: null, sleep: 90, zones: { '1:1': { on: false, setpoint: null }, '1:2': { on: null, setpoint: 20 } } }, zones);
  assert.deepEqual(cmds, [{ systemID: 1, zoneID: 1, on: 0 }, { systemID: 1, zoneID: 2, setpoint: 20, sleep: 90 }]);
  assert.throws(() => validateScene({ name: 'x', sleep: 45, zones: { '*': { on: true } } }));
});

test('rutina por temperatura: condición y franja horaria', () => {
  const rule = validateRule({ name: 'Frío en el salón', zone: '1:1', op: 'below', value: '19', sceneId: 2 });
  assert.equal(ruleMatches(rule, 18.5, new Date(2026, 10, 16, 12, 0)), true);
  assert.equal(ruleMatches(rule, 19, new Date(2026, 10, 16, 12, 0)), false);
  assert.equal(ruleMatches(rule, null, new Date()), false);
  assert.equal(ruleMatches({ ...rule, enabled: false }, 10, new Date()), false);
  const night = { ...rule, from: '23:00', to: '07:00' };
  assert.equal(ruleMatches(night, 18, new Date(2026, 10, 16, 23, 30)), true);
  assert.equal(ruleMatches(night, 18, new Date(2026, 10, 16, 3, 0)), true);
  assert.equal(ruleMatches(night, 18, new Date(2026, 10, 16, 12, 0)), false);
  assert.equal(ruleMatches({ ...rule, op: 'above', value: 26 }, 27, new Date()), true);
  assert.throws(() => validateRule({ name: 'x', zone: '1:1', op: 'below', value: 19, sceneId: 2, from: '23:00' }));
  assert.throws(() => validateRule({ name: 'x', zone: 'nada', op: 'below', value: 19, sceneId: 2 }));
});

test('la dirección del aire se lee, pero no se envía a la máquina', () => {
  assert.deepEqual(salon.heatAngles, [90, 50, 45, 40]);
  assert.equal(salon.heatAngle, 0);
  assert.throws(() => buildCommands(salon, { heatangle: 2 }), /nada que cambiar/);
});

test('uso por día: suma los minutos con la máquina trabajando', () => {
  const now = new Date(2026, 10, 16, 18, 0);
  const at = (d, h, m) => new Date(2026, 10, d, h, m).getTime();
  const rows = [
    { ts: at(16, 8, 0), demand: 1 }, { ts: at(16, 8, 5), demand: 1 }, { ts: at(16, 8, 10), demand: 0 },
    { ts: at(15, 23, 55), demand: 1 }, { ts: at(1, 12, 0), demand: 1 },
  ];
  const days = usageByDay(rows, 7, now);
  assert.equal(days.length, 7);
  assert.deepEqual(days.at(-1), { day: '2026-11-16', minutes: 10 });
  assert.deepEqual(days.at(-2), { day: '2026-11-15', minutes: 5 });
  assert.equal(days[0].minutes, 0);
  // Muestras de más (un reinicio a los 2 minutos) no inflan la cuenta.
  const extra = usageByDay([{ ts: at(16, 9, 0), demand: 1 }, { ts: at(16, 9, 2), demand: 1 }, { ts: at(16, 9, 7), demand: 0 }], 1, now);
  assert.equal(extra[0].minutes, 7);
});

test('se comprueba si la máquina ha aplicado de verdad una orden', () => {
  assert.equal(commandApplied({ systemID: 1, zoneID: 2, on: 1, setpoint: 21 }, zones), true);
  assert.equal(commandApplied({ systemID: 1, zoneID: 2, setpoint: 22 }, zones), false);
  assert.equal(commandApplied({ systemID: 1, zoneID: 1, mode: 3 }, zones), true);
  assert.equal(commandApplied({ systemID: 9, zoneID: 9, on: 1 }, zones), false);
});

test('la localidad del tiempo se guarda con coordenadas aproximadas', () => {
  assert.deepEqual(validatePlace({ name: ' Madrid ', lat: 40.4165, lon: -3.70256 }), { name: 'Madrid', lat: 40.42, lon: -3.7 });
  assert.throws(() => validatePlace({ name: 'x', lat: 200, lon: 0 }));
  assert.throws(() => validatePlace({ name: '', lat: 1, lon: 1 }));
});

test('modo para toda la casa: va a la zona maestra, solo o junto al resto de cambios', () => {
  assert.deepEqual(bulkCommands(zones, 'all', { mode: 2 }), [{ systemID: 1, zoneID: 1, mode: 2 }]);
  assert.deepEqual(bulkCommands(zones, ['1:2'], { mode: 4, on: true }),
    [{ systemID: 1, zoneID: 1, mode: 4 }, { systemID: 1, zoneID: 2, on: 1 }]);
  assert.throws(() => bulkCommands(zones, 'all', { mode: 7 }), /no está disponible/);
});
