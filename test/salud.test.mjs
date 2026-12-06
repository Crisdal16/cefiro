import test from 'node:test';
import assert from 'node:assert/strict';
import { Salud, TOLERANCIA, BUSCAR_TRAS_MS, causaDe } from '../server/salud.mjs';
import { ipsFromArp } from '../server/airzone.mjs';

test('encuentra la IP nueva de la máquina por su MAC en la tabla ARP (Windows y Linux/macOS)', () => {
  const windows = `Interfaz: 192.168.0.21 --- 0x7
  Dirección de Internet          Dirección física      Tipo
  192.168.0.1           a4-2b-b0-11-22-33     dinámico
  192.168.0.37          02-00-5e-10-aa-01     dinámico`;
  assert.deepEqual(ipsFromArp(windows, '02:00:5E:10:AA:01'), ['192.168.0.37']);
  const unix = '? (192.168.1.50) at 2:0:5e:10:aa:1 on en0 ifscope [ethernet]';
  assert.deepEqual(ipsFromArp(unix, '02:00:5E:10:AA:01'), ['192.168.1.50']);
  assert.deepEqual(ipsFromArp(windows, null), []);
});

const reloj = (inicio = 1_000_000) => { let t = inicio; const f = () => t; f.avanza = (ms) => { t += ms; }; return f; };

test('un fallo suelto no se muestra como corte y queda apuntado como tropiezo', () => {
  const now = reloj();
  const s = new Salud({ now });
  assert.equal(s.fallo('La máquina no responde en 1.2.3.4:3000').mostrar, false);
  now.avanza(5000);
  assert.equal(s.exito({ host: '1.2.3.4:3000' }), null);
  assert.equal(s.m.tropiezos, 1);
  assert.equal(s.m.cortes, 0);
});

test('tras varios fallos seguidos es un corte, se recuerda y se mide al volver', () => {
  const now = reloj();
  const s = new Salud({ now });
  let r;
  for (let i = 0; i < TOLERANCIA; i++) { r = s.fallo('La máquina no responde en x'); now.avanza(5000); }
  assert.equal(r.mostrar, true);
  assert.equal(s.m.cortes, 1);
  assert.equal(s.m.causas['sin-respuesta'], 1);
  const corte = s.exito({ host: 'x', mac: 'AA:BB' });
  assert.equal(corte, TOLERANCIA * 5000);
  assert.ok(s.m.incidencias[0].fin);
  assert.equal(s.m.mac, 'AA:BB');
});

test('busca la máquina en la red solo tras un rato sin respuesta y sin repetir enseguida', () => {
  const now = reloj();
  const s = new Salud({ now });
  assert.equal(s.fallo('no responde').buscar, false);
  now.avanza(BUSCAR_TRAS_MS);
  assert.equal(s.fallo('no responde').buscar, true);
  now.avanza(5000);
  assert.equal(s.fallo('no responde').buscar, false);
});

test('elige la máquina por su MAC aunque haya varias en la red', () => {
  const s = new Salud({ memoria: { mac: 'aa:bb:cc' } });
  const elegida = s.elegir([{ host: 'a:3000', mac: 'ff:ff' }, { host: 'b:3000', mac: 'AA:BB:CC' }]);
  assert.equal(elegida.host, 'b:3000');
  // Con la MAC conocida, nunca se cambia a otra máquina aunque sea la única que aparece.
  assert.equal(s.elegir([{ host: 'c:3000', mac: '11:22:33' }]), null);
  assert.equal(new Salud().elegir([{ host: 'a' }, { host: 'b' }]), null);
  assert.equal(new Salud().elegir([{ host: 'a' }]).host, 'a');
});

test('la memoria sobrevive a un reinicio y el diagnóstico la explica', () => {
  const s = new Salud();
  s.ipCambiada('192.168.1.50:3000', '192.168.1.77:3000');
  const otra = new Salud({ memoria: JSON.parse(JSON.stringify(s.m)) });
  assert.equal(otra.m.cambiosDeIp, 1);
  assert.match(otra.diagnostico().join(' '), /IP fija/);
  assert.equal(causaDe('La máquina devolvió una respuesta que no se entiende'), 'error-maquina');
});
