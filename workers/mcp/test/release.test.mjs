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
