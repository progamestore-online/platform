import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { dispatchWfpReadOnly } = await import('../src/wfp-dispatch.ts');
const hostname = 'car-studio.progamestore.online';
const creationId = '4052496a-261c-41e7-8e12-51b6ac56a9cb';
const namespaceId = '6a9a432d-47cf-4fac-b89b-c81872e725d5';
const scriptName = 'pgs-4052496a261c41e78e1251b6ac56a9cb';
const receipt = {
  profile: 'wfp-first-read-only-v1',
  state: 'VERIFIED_IMMUTABLE_SCRIPT',
  hostname,
  gameId: 'car-studio',
  creationId,
  namespaceId,
  scriptName,
  scriptTag: 'a'.repeat(32),
  sourceSha: 'b'.repeat(40),
  proofSha256: 'c'.repeat(64),
  revision: 1,
};
function fixture(
  value = receipt,
  bodyResponse = () =>
    new Response('car', {
      headers: {
        'Set-Cookie': 'pgs_token=wrong; Domain=progamestore.online',
        'Clear-Site-Data': '"cookies"',
        'Content-Type': 'text/plain',
      },
    }),
) {
  const calls = [];
  const env = {
    WFP_DISPATCHER_ENABLED: 'true',
    WFP_NAMESPACE_ID: namespaceId,
    WFP_ROUTES: {
      async resolvePublishedWfpRoute(host) {
        calls.push(['lookup', host]);
        return value;
      },
    },
    GAMES: {
      get(name, args, opts) {
        calls.push(['get', name, args, opts]);
        return {
          async fetch(req) {
            calls.push(['fetch', req]);
            return bodyResponse();
          },
        };
      },
    },
  };
  return {
    calls,
    env,
    call: (path = '/', init = {}, site = hostname) =>
      dispatchWfpReadOnly(new Request(`https://${site}${path}`, init), env),
  };
}
test('verified host is resolved by private binding and dispatched by immutable creation identity', async () => {
  const f = fixture();
  const r = await f.call('/garage?target=other', {
    headers: {
      Cookie: 'pgs_token=private',
      Authorization: 'Bearer private',
      'CF-Access-Jwt-Assertion': 'private',
      'X-PGS-Receipt': 'forged',
      'X-Forwarded-Host': 'attacker.test',
      'X-Original-URL': '/api',
      Accept: 'text/plain',
    },
  });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'car');
  assert.deepEqual(f.calls[0], ['lookup', hostname]);
  assert.deepEqual(f.calls[1], ['get', scriptName, {}, { limits: { cpuMs: 50, subRequests: 20 } }]);
  const req = f.calls[2][1];
  assert.equal(req.redirect, 'manual');
  assert.equal(req.url, `https://${hostname}/garage?target=other`);
  for (const h of [
    'Cookie',
    'Authorization',
    'CF-Access-Jwt-Assertion',
    'X-PGS-Receipt',
    'X-Forwarded-Host',
    'X-Original-URL',
  ])
    assert.equal(req.headers.get(h), null);
  assert.equal(req.headers.get('Accept'), 'text/plain');
  assert.equal(r.headers.get('Set-Cookie'), null);
  assert.equal(r.headers.get('Clear-Site-Data'), null);
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
});
test('disabled and reserved hosts never resolve a tenant', async () => {
  const f = fixture();
  f.env.WFP_DISPATCHER_ENABLED = 'false';
  assert.equal((await f.call()).status, 404);
  f.env.WFP_DISPATCHER_ENABLED = 'true';
  for (const host of [
    'mcp.progamestore.online',
    'influenca.progamestore.online',
    'canvas-club.progamestore.online',
    'pop-world.progamestore.online',
    'carrier.other.test',
    'other.car-studio.progamestore.online',
  ])
    assert.equal((await f.call('/', {}, host)).status, 404);
  f.env.WFP_PROTECTED_HOSTS = JSON.stringify(['car-studio']);
  assert.equal((await f.call()).status, 404);
  assert.equal(f.calls.length, 0);
});
test('wrong source host, namespace, game or creation-derived script never calls provider', async () => {
  for (const override of [
    { hostname: 'venue-studio.progamestore.online' },
    { namespaceId: creationId },
    { gameId: 'venue-studio' },
    { creationId: namespaceId },
    { scriptName: `pgs-${'0'.repeat(32)}` },
    { state: 'STAGED' },
    { profile: 'wrong' },
    { proofSha256: 'fake' },
  ]) {
    const f = fixture({ ...receipt, ...override });
    assert.equal((await f.call()).status, 503);
    assert.equal(f.calls.length, 1);
  }
  const f = fixture(null);
  assert.equal((await f.call()).status, 404);
  assert.equal(f.calls.length, 1);
});
test('pilot rejects API, writes, spoofed host and upgrade before lookup', async () => {
  const f = fixture();
  for (const path of [
    '/api',
    '//api/posts',
    '/api;v=1',
    '/api/posts',
    '/_pgs/internal',
    '/api%2Fposts',
    '/%61pi/posts',
    '/api%252fposts',
    '/api/%2e%2e/%2fapi',
  ])
    assert.equal((await f.call(path)).status, 404);
  assert.equal((await f.call('/', { method: 'POST' })).status, 405);
  assert.equal((await f.call('/', { headers: { Host: 'other.progamestore.online' } })).status, 404);
  assert.equal((await f.call('/', { headers: { Upgrade: 'websocket' } })).status, 404);
  assert.equal(f.calls.length, 0);
});
test('HEAD, missing binding, malformed config, and redirects fail closed', async () => {
  const f = fixture();
  const head = await f.call('/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const missing = fixture();
  delete missing.env.GAMES;
  assert.equal((await missing.call()).status, 503);
  const malformed = fixture();
  malformed.env.WFP_PROTECTED_HOSTS = '{}';
  assert.equal((await malformed.call()).status, 503);
  const redirect = fixture(receipt, () => Response.redirect('https://other.test/', 302));
  assert.equal((await redirect.call()).status, 503);
  assert.equal(redirect.calls.length, 3);
});
