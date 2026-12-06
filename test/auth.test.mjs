import test from 'node:test';
import assert from 'node:assert/strict';
import { hostAllowed, writeAllowed } from '../server/auth.mjs';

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
