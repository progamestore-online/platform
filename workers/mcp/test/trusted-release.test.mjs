import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { trustedRelease } = await import('../src/trusted-release.ts');
const sha = 'a'.repeat(40);
const request = {
  gameId: 'my-game',
  ownerId: 'owner',
  sha,
  workerName: 'promy-game',
  route: 'my-game.progamestore.online/*',
  binding: 'ROOM',
};
function setup() {
  const state = {
    gameId: 'my-game',
    ownerId: 'owner',
    repo: 'progamestore-online/my-game',
    repoId: 123,
    template: 'template-realtime',
    phase: 'CREATED',
    artifactSha: null,
    receipt: null,
    error: null,
  };
  let calls = 0;
  const store = {
    getRelease: async (id) => (id === state.gameId ? structuredClone(state) : null),
    beginRelease: async (_id, _owner, value) => {
      state.phase = 'DEPLOYING';
      state.artifactSha = value;
      return true;
    },
    finishRelease: async (_id, _sha, receipt) => {
      state.phase = 'DEPLOYED';
      state.receipt = receipt;
    },
    failRelease: async () => {
      state.phase = 'CREATED';
      state.error = 'Trusted deployment failed';
    },
  };
  const provider = {
    validateArtifact: async (_target, value) => ({ sha: value }),
    deploy: async (_target, value) => {
      calls++;
      assert.equal(state.phase, 'DEPLOYING');
      return { sha: value, deploymentId: 'deploy-1' };
    },
    verifyLive: async () => true,
  };
  return {
    store,
    provider,
    get state() {
      return state;
    },
    get calls() {
      return calls;
    },
  };
}
test('validates target and artifact before deploying; replay returns receipt', async () => {
  const x = setup();
  for (const changes of [
    { gameId: 'other' },
    { ownerId: 'other' },
    { workerName: 'proother' },
    { route: 'other.progamestore.online/*' },
    { binding: 'GAME' },
  ])
    await assert.rejects(
      trustedRelease(x.store, x.provider, { ...request, ...changes }),
      /not allowed/,
    );
  await assert.rejects(
    trustedRelease(
      x.store,
      { ...x.provider, validateArtifact: async () => ({ sha: 'b'.repeat(40) }) },
      request,
    ),
    /SHA mismatch/,
  );
  const receipt = await trustedRelease(x.store, x.provider, request);
  assert.equal(receipt.sha, sha);
  assert.equal(x.state.phase, 'DEPLOYED');
  assert.deepEqual(await trustedRelease(x.store, x.provider, request), receipt);
  assert.equal(x.calls, 1);
});
test('records a safe failure and allows retry', async () => {
  const x = setup();
  await assert.rejects(
    trustedRelease(
      x.store,
      {
        ...x.provider,
        deploy: async () => {
          throw Error('provider details');
        },
      },
      request,
    ),
    /Trusted deployment failed/,
  );
  assert.equal(x.state.phase, 'CREATED');
  assert.equal(x.state.error, 'Trusted deployment failed');
  assert.equal((await trustedRelease(x.store, x.provider, request)).sha, sha);
});
