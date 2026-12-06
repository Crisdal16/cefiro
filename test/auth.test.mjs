import test from 'node:test';
import assert from 'node:assert/strict';
import { hostAllowed, writeAllowed, createAuth, hashPassword } from '../server/auth.mjs';

test('contraseña: el bloqueo es por dirección y el tope global frena sin dejar fuera a nadie', async () => {
  const kv = { password: hashPassword('correcta1') };
  const auth = createAuth({ get: (k) => kv[k] ?? null, sessions: {} });
  const opt = { slowMs: 30 };
  for (let i = 0; i < 5; i++) await auth.checkPassword('mala', 'fuera:1.2.3.4', opt);
  await assert.rejects(() => auth.checkPassword('correcta1', 'fuera:1.2.3.4', opt), /Demasiados/);
  assert.equal(await auth.checkPassword('correcta1', 'casa', opt), true); // los de casa siguen entrando
  for (let i = 0; i < 25; i++) await auth.checkPassword('mala', `fuera:10.0.0.${i}`, opt); // 30 fallos en un minuto
  const t0 = Date.now();
  // Con el tope alcanzado, otra dirección con la contraseña buena entra, solo que más despacio.
  assert.equal(await auth.checkPassword('correcta1', 'fuera:5.6.7.8', opt), true);
  assert.ok(Date.now() - t0 >= 25);
});

test('sin contraseña solo se aceptan nombres de casa (contra el DNS rebinding)', () => {
  const o = { passwordSet: false, machineName: 'PC-SALON' };
  for (const h of ['localhost:8787', '127.0.0.1:8787', '192.168.0.21:8787', '[::1]:8787', 'pc-salon:8787', 'pc-salon.local:8787', 'casa.tail1234.ts.net'])
    assert.equal(hostAllowed(h, o), true, h);
  for (const h of ['ataque.example.com:8787', 'evil.com', '', undefined]) assert.equal(hostAllowed(h, o), false, String(h));
  assert.equal(hostAllowed('cefiro.midominio.es', { passwordSet: true }), true);
});

test('las órdenes deben llegar como JSON y desde el propio Céfiro (contra CSRF)', () => {
  const req = (method, headers) => ({ method, headers: { host: '192.168.0.21:8787', ...headers } });
  assert.equal(writeAllowed(req('GET', {})), true);
  assert.equal(writeAllowed(req('POST', { 'content-type': 'application/x-www-form-urlencoded' })), false);
  assert.equal(writeAllowed(req('POST', { 'content-type': 'application/json' })), true);
  assert.equal(writeAllowed(req('POST', { 'content-type': 'application/json', origin: 'http://192.168.0.21:8787' })), true);
  assert.equal(writeAllowed(req('POST', { 'content-type': 'application/json', origin: 'https://evil.com' })), false);
});
