import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { deployStatus } = await import('../src/tools/release.ts');
const sha = 'a'.repeat(40);
const old = 'b'.repeat(40);
const registry = {
  listGames: async () => [
    {
      id: 'owned',
      name: 'Owned',
      repo: 'progamestore-online/owned',
      ownerId: 'u',
      state: 'ready',
      createdAt: null,
    },
  ],
};

test('reports absent, running, failed, successful and stale releases with live build', async () => {
  const original = globalThis.fetch;
  let run = null;
  let build = sha;
  let down = false;
  globalThis.fetch = async (url) => {
    if (url.includes('/git/ref/')) return Response.json({ object: { sha } });
    if (url.includes('/workflows/')) return Response.json({ workflow_runs: run ? [run] : [] });
    if (String(url).includes('/jobs?'))
      return Response.json({
        jobs: [
          {
            check_run_url: 'https://api.github.com/check-runs/5',
            steps: [{ name: 'Build', conclusion: 'failure' }],
          },
        ],
      });
    if (String(url).includes('/actions/jobs/7/logs'))
      return new Response(null, {
        status: 302,
        headers: { location: 'https://fake.actions.githubusercontent.com/log' },
      });
    if (String(url).includes('fake.actions.githubusercontent.com'))
      return new Response('2026-01-01 ##[error]password=secret');
    if (url.includes('/annotations?')) return Response.json([{ message: 'password=secret' }]);
    throw Error(url);
  };
  const address = async (url) =>
    down
      ? new Response(null, { status: 503 })
      : new Response(url.includes('pgs-build-id') ? build : 'ok');
  try {
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).run, null);
    run = {
      id: 1,
      head_sha: sha,
      status: 'in_progress',
      conclusion: null,
      html_url: 'https://example.com/run',
    };
    assert.equal(
      (await deployStatus(registry, 'owned', 'token', address)).run.status,
      'in_progress',
    );
    run = { ...run, status: 'completed', conclusion: 'failure' };
    const failed = await deployStatus(registry, 'owned', 'token', address);
    assert.deepEqual(failed.failure, { step: 'Build', message: '[redacted]' });
    assert.ok(!JSON.stringify(failed).includes('secret'));
    run = { ...run, conclusion: 'success' };
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).live, 'yes');
    build = old;
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).live, 'no');
    down = true;
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).live, 'no');
    run = { ...run, head_sha: old };
    const stale = await deployStatus(registry, 'owned', 'token', address);
    assert.notEqual(stale.mainSha, stale.run.head_sha);
    assert.equal(
      (
        await deployStatus(registry, 'owned', 'token', async () => {
          throw Error('offline');
        })
      ).live,
      'unknown',
    );
    globalThis.fetch = async () => {
      throw Error('offline');
    };
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).run, 'unknown');
  } finally {
    globalThis.fetch = original;
  }
});

test('publish requires owner and confirmation and only changes state for a current live successful release', async () => {
  const { publishGame } = await import('../src/tools/release.ts');
  const original = globalThis.fetch;
  let head = sha;
  let run = null;
  let address = sha;
  let changes = 0;
  const store = {
    ...registry,
    getRelease: async () => ({
      receipt: { sha, source: 'automatic', deploymentId: 'd1', deployedAt: '2026-01-01T00:00:00Z' },
    }),
    publishGame: async () => {
      changes++;
    },
  };
  globalThis.fetch = async (url) => {
    if (url.includes('/git/ref/')) return Response.json({ object: { sha: head } });
    if (url.includes('/workflows/')) return Response.json({ workflow_runs: run ? [run] : [] });
    throw Error(url);
  };
  const live = async (url) => new Response(url.includes('pgs-build-id') ? address : 'ok');
  const call = (user = 'u', dry = false, confirm = true) =>
    publishGame(store, user, 'owned', dry, confirm, undefined, 'token', live);
  try {
    await assert.rejects(call('u', false, false), /Confirmation/);
    await assert.rejects(call('other'), /ownership/);
    assert.deepEqual((await call()).missing, ['no release run']);
    run = {
      id: 1,
      head_sha: sha,
      status: 'in_progress',
      conclusion: null,
      html_url: 'https://example.com/run',
    };
    assert.ok((await call()).missing.includes('successful release'));
    run = { ...run, status: 'completed', conclusion: 'failure' };
    assert.ok((await call()).missing.includes('successful release'));
    run = { ...run, conclusion: 'success' };
    head = old;
    assert.ok((await call()).missing.includes('newest commit has not been released'));
    head = sha;
    address = old;
    assert.ok((await call()).missing.includes('live address does not serve release'));
    address = sha;
    assert.equal((await call('u', true)).published, false);
    assert.equal(changes, 0);
    const result = await call();
    assert.equal(result.published, true);
    assert.match(result.message, /does not list/);
    assert.equal(changes, 1);
    globalThis.fetch = async () => {
      throw Error('offline');
    };
    assert.ok((await call()).missing.includes('release status unknown'));
    assert.equal(changes, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test('publishing refuses when main changes during verification', async () => {
  const { publishGame } = await import('../src/tools/release.ts');
  const original = globalThis.fetch;
  let reads = 0;
  let writes = 0;
  const store = {
    ...registry,
    getRelease: async () => ({
      receipt: { sha, source: 'automatic', deploymentId: 'd1', deployedAt: '2026-01-01T00:00:00Z' },
    }),
    publishGame: async () => {
      writes++;
    },
  };
  globalThis.fetch = async (url) => {
    if (url.includes('/git/ref/'))
      return Response.json({ object: { sha: ++reads === 1 ? sha : old } });
    if (url.includes('/workflows/'))
      return Response.json({
        workflow_runs: [
          {
            id: 1,
            head_sha: sha,
            status: 'completed',
            conclusion: 'success',
            html_url: 'https://example.com/run',
          },
        ],
      });
    throw Error(url);
  };
  try {
    const result = await publishGame(
      store,
      'u',
      'owned',
      false,
      true,
      undefined,
      'token',
      async (url) => new Response(url.includes('pgs-build-id') ? sha : 'ok'),
    );
    assert.equal(result.published, false);
    assert.equal(writes, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('manual and missing receipts block catalog publication', async () => {
  const { publishGame } = await import('../src/tools/release.ts');
  const original = globalThis.fetch;
  globalThis.fetch = async (url) =>
    url.includes('/git/ref/')
      ? Response.json({ object: { sha } })
      : Response.json({
          workflow_runs: [
            {
              id: 1,
              head_sha: sha,
              status: 'completed',
              conclusion: 'success',
              html_url: 'https://example.com/run',
            },
          ],
        });
  try {
    for (const receipt of [
      null,
      { sha, source: 'manual', deploymentId: 'd', deployedAt: '2026-01-01T00:00:00Z' },
    ]) {
      const store = {
        ...registry,
        getRelease: async () => ({ receipt }),
        publishGame: async () => {
          throw Error('must not publish');
        },
      };
      const result = await publishGame(
        store,
        'u',
        'owned',
        false,
        true,
        undefined,
        'token',
        async (url) => new Response(url.includes('pgs-build-id') ? sha : 'ok'),
      );
      assert.ok(result.missing.includes('verified automatic deployment receipt'));
    }
  } finally {
    globalThis.fetch = original;
  }
});
