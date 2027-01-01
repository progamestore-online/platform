import assert from 'node:assert/strict';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { PendingProvisionLedger, pendingProvisionPolicy } = await import(
  '../src/pending-provision.ts'
);

const input = {
  creationId: '20270000-1000-4000-8000-000000000001',
  gameId: 'future-game',
  ownerId: 'verified-owner',
  template: 'template-realtime',
  templateRepoId: 1247095094,
  templateSha: 'bea5c38d5dc26e22cde693041a1935e028b7d801',
  repoOwnerId: 281560872,
  accountId: 'a'.repeat(32),
  zoneId: 'b'.repeat(32),
  buildBlob: 'b'.repeat(40),
  callerBlob: 'c'.repeat(40),
  reusableWorkflowSha: 'd'.repeat(40),
};
const p = pendingProvisionPolicy(input);
const identity = {
  repoId: 1512345678,
  repository: p.repository,
  repoOwnerId: p.repoOwnerId,
  ref: p.ref,
};
const evidence = [
  {
    step: 'REPOSITORY',
    ...identity,
    creationId: p.creationId,
    templateRepoId: p.templateRepoId,
    templateSha: p.templateSha,
    sourceSha: '1'.repeat(40),
    provenanceVerified: true,
  },
  {
    step: 'SCAFFOLD',
    ...identity,
    parentSha: '1'.repeat(40),
    sourceSha: '2'.repeat(40),
    buildBlob: p.buildBlob,
    buildPath: p.buildPath,
    legacyDeploymentAbsent: true,
    callerAbsent: true,
  },
  {
    step: 'OWNER',
    ...identity,
    ownerId: p.ownerId,
    sourceSha: '2'.repeat(40),
    creationId: p.creationId,
    ownerRecordVerified: true,
  },
  {
    step: 'CALLER',
    ...identity,
    parentSha: '2'.repeat(40),
    sourceSha: '3'.repeat(40),
    callerBlob: p.callerBlob,
    callerPath: p.callerPath,
    buildBlob: p.buildBlob,
    reusableWorkflowRef: p.reusableWorkflowRef,
    legacyDeploymentAbsent: true,
  },
];

function setup() {
  const db = new DatabaseSync(':memory:');
  const storage = {
    sql: {
      exec(query, ...args) {
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const blocked = new Set();
  const config = {};
  const operator = {
    target: {
      template: input.template,
      templateRepoId: input.templateRepoId,
      templateSha: input.templateSha,
      repoOwnerId: input.repoOwnerId,
      accountId: input.accountId,
      zoneId: input.zoneId,
      buildBlob: input.buildBlob,
      callerBlob: input.callerBlob,
      reusableWorkflowSha: input.reusableWorkflowSha,
    },
  };
  const admit = {
    operatorPolicy: (game) => operator.target && { gameId: game, ...operator.target },
    registry: (policy, repoId) =>
      !blocked.has(policy.gameId) && !blocked.has(policy.ownerId) && !blocked.has(repoId),
    staticConfig: () => config,
  };
  return {
    db,
    blocked,
    ledger: new PendingProvisionLedger(storage, admit),
    storage,
    admit,
    config,
    operator,
  };
}

function begin(ledger, state, step) {
  return ledger.begin(p.gameId, p.creationId, state.revision, step);
}
function settle(ledger, state, receipt, mode = 'readback') {
  return ledger.settle(
    p.gameId,
    p.creationId,
    state.revision,
    state.intent.attemptId,
    receipt,
    mode,
  );
}

test('only exact reviewed templates and slug-derived isolated target are accepted', () => {
  assert.equal(p.workerName, 'profuture-game');
  assert.equal(p.routePattern, 'future-game.progamestore.online/*');
  assert.equal(p.binding, 'ROOM');
  assert.equal(p.migrationTag, 'v1');
  assert.equal(p.mainModule, 'worker.js');
  assert.equal(p.proofPath, 'pgs-release-proof.json');
  for (const v of [
    { templateRepoId: 1 },
    { templateSha: 'f'.repeat(40) },
    { template: 'unreviewed' },
    { gameId: '../platform' },
    { gameId: 'UPPERCASE' },
    { gameId: 'mcp' },
    { gameId: 'template-new' },
    { repoOwnerId: 1 },
    { gameId: 'future-game', workerName: 'progamestore-mcp' },
    { accountId: 'not-id' },
  ])
    assert.throws(() => pendingProvisionPolicy({ ...input, ...v }));
  const turn = pendingProvisionPolicy({
    ...input,
    template: 'template-turn-based',
    templateRepoId: 1247094985,
    templateSha: 'f98a5e46ae57509e72605d0d744388d2eca3928a',
  });
  assert.equal(turn.binding, 'GAME');
  const world = pendingProvisionPolicy({
    ...input,
    template: 'template-3d-persistent',
    templateRepoId: 1247141806,
    templateSha: '273becd1ca8badaa307b755ed271a312304af785',
  });
  assert.equal(world.className, 'WorldDO');
});

test('reservation is idempotent and rejects different owner, creation or exact policy', () => {
  const { ledger, db } = setup();
  const first = ledger.reserve(input);
  assert.deepEqual(ledger.reserve(input), first);
  for (const changes of [
    { ownerId: 'intruder' },
    { callerBlob: 'f'.repeat(40) },
    { zoneId: 'f'.repeat(32) },
  ])
    assert.throws(() => ledger.reserve({ ...input, ...changes }), /conflict|operator policy/);
  assert.throws(() => ledger.reserve({ ...input, gameId: 'another-game' }), /UNIQUE/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM pending_provision_audit').get().n, 1);
});

test('external write intent is durable, fenced across restart, and cannot be blindly retried', () => {
  const { ledger, storage, admit, db } = setup();
  const reserved = ledger.reserve(input);
  const acquired = begin(ledger, reserved, 'REPOSITORY');
  assert.equal(acquired.disposition, 'ACQUIRED');
  const restarted = new PendingProvisionLedger(storage, admit);
  assert.deepEqual(begin(restarted, reserved, 'REPOSITORY'), {
    disposition: 'FENCED',
    state: acquired.state,
  });
  const uncertain = restarted.markUncertain(
    p.gameId,
    p.creationId,
    acquired.state.revision,
    acquired.state.intent.attemptId,
  );
  assert.equal(uncertain.phase, 'RECONCILE_REQUIRED');
  assert.equal(begin(restarted, uncertain, 'REPOSITORY').disposition, 'FENCED');
  assert.throws(() => settle(restarted, acquired.state, evidence[0]), /Stale/);
  assert.throws(() => settle(restarted, uncertain, null, 'reconcile'));
  assert.throws(() =>
    settle(restarted, uncertain, { ...evidence[0], provenanceVerified: false }, 'reconcile'),
  );
  assert.equal(restarted.status(p.gameId, p.creationId).phase, 'RECONCILE_REQUIRED');
  const done = settle(restarted, uncertain, evidence[0], 'reconcile');
  assert.equal(done.phase, 'PENDING');
  assert.deepEqual(
    db
      .prepare('SELECT event FROM pending_provision_audit ORDER BY revision')
      .all()
      .map((r) => r.event),
    ['RESERVED', 'WRITE_INTENT', 'UNCERTAIN', 'RECONCILED_EFFECT'],
  );
});

test('ordered verified repo/scaffold/owner/caller never claims first release ready', () => {
  const { ledger, db } = setup();
  let state = ledger.reserve(input);
  assert.throws(() => begin(ledger, state, 'CALLER'), /Out-of-order/);
  for (const receipt of evidence) {
    const acquired = begin(ledger, state, receipt.step);
    assert.equal(acquired.disposition, 'ACQUIRED');
    assert.equal(acquired.state.phase, 'WRITE_INTENT');
    assert.throws(
      () =>
        ledger.settle(
          p.gameId,
          p.creationId,
          acquired.state.revision,
          crypto.randomUUID(),
          receipt,
          'readback',
        ),
      /Stale/,
    );
    state = settle(ledger, acquired.state, receipt);
    assert.throws(() => settle(ledger, acquired.state, receipt), /Stale/);
  }
  assert.equal(state.phase, 'AWAITING_FIRST_RELEASE');
  assert.equal(state.completed.length, 4);
  assert.equal(state.intent, null);
  assert.throws(() => begin(ledger, state, 'CALLER'), /Out-of-order/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM pending_provision_audit').get().n, 9);
});

test('rejects owner/repository/ref/template/source/workflow changes and keeps exact intent', () => {
  const { ledger } = setup();
  let state = ledger.reserve(input);
  const negatives = [
    [
      { repoOwnerId: 1 },
      { repository: 'foreign/game' },
      { templateRepoId: 1 },
      { creationId: crypto.randomUUID() },
      { ref: 'refs/heads/dev' },
    ],
    [
      { repoId: 1 },
      { parentSha: 'e'.repeat(40) },
      { sourceSha: '1'.repeat(40) },
      { buildBlob: 'e'.repeat(40) },
      { legacyDeploymentAbsent: false },
      { callerAbsent: false },
    ],
    [{ ownerId: 'different' }, { sourceSha: 'e'.repeat(40) }, { ownerRecordVerified: false }],
    [
      { callerBlob: 'e'.repeat(40) },
      { reusableWorkflowRef: p.reusableWorkflowRef.replace(p.reusableWorkflowSha, 'f'.repeat(40)) },
      { buildBlob: 'e'.repeat(40) },
      { parentSha: 'e'.repeat(40) },
      { legacyDeploymentAbsent: false },
    ],
  ];
  for (const [i, receipt] of evidence.entries()) {
    const active = begin(ledger, state, receipt.step).state;
    for (const patch of negatives[i])
      assert.throws(() => settle(ledger, active, { ...receipt, ...patch }));
    assert.deepEqual(ledger.status(p.gameId, p.creationId), active);
    state = settle(ledger, active, receipt);
  }
});

test('static registration/owner admission changes block every transition and existing reservation', () => {
  const { ledger, blocked } = setup();
  blocked.add(p.gameId);
  assert.throws(() => ledger.reserve(input), /not admitted/);
  blocked.clear();
  const state = ledger.reserve(input);
  blocked.add(p.ownerId);
  assert.throws(() => begin(ledger, state, 'REPOSITORY'), /not admitted/);
  blocked.clear();
  const active = begin(ledger, state, 'REPOSITORY').state;
  blocked.add(identity.repoId);
  assert.throws(() => settle(ledger, active, evidence[0]), /not admitted/);
  blocked.clear();
  const done = settle(ledger, active, evidence[0]);
  blocked.add(identity.repoId);
  assert.throws(() => ledger.reserve(input), /not admitted/);
  assert.throws(() => begin(ledger, done, 'SCAFFOLD'), /not admitted/);
});

test('another reservation cannot claim the same verified repository identity', () => {
  const { ledger } = setup();
  const first = ledger.reserve(input);
  settle(ledger, begin(ledger, first, 'REPOSITORY').state, evidence[0]);
  const second = ledger.reserve({
    ...input,
    gameId: 'another-game',
    creationId: crypto.randomUUID(),
  });
  const intent = ledger.begin(
    second.policy.gameId,
    second.policy.creationId,
    second.revision,
    'REPOSITORY',
  ).state;
  assert.throws(
    () =>
      ledger.settle(
        second.policy.gameId,
        second.policy.creationId,
        intent.revision,
        intent.intent.attemptId,
        {
          ...evidence[0],
          repository: second.policy.repository,
          creationId: second.policy.creationId,
        },
        'readback',
      ),
    /UNIQUE/,
  );
  assert.deepEqual(ledger.status(second.policy.gameId, second.policy.creationId), intent);
});

test('state transition and audit are atomic even if the audit write fails', () => {
  const { ledger, db } = setup();
  const reserved = ledger.reserve(input);
  db.exec(
    "CREATE TRIGGER fail_audit BEFORE INSERT ON pending_provision_audit WHEN NEW.revision = 1 BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
  );
  assert.throws(() => begin(ledger, reserved, 'REPOSITORY'), /audit unavailable/);
  assert.deepEqual(ledger.status(p.gameId, p.creationId), reserved);
  assert.equal(db.prepare('SELECT count(*) AS n FROM pending_provision_audit').get().n, 1);
});

test('genuine static registry schema and exact game/worker/repo collisions take precedence', () => {
  const { ledger, config } = setup();
  const staticRegistration = {
    gameId: 'legacy-game',
    repoId: 123,
    repoOwnerId: p.repoOwnerId,
    oidcSubjectMode: 'immutable',
    audience: 'https://mcp.progamestore.online/release',
    jobWorkflowRef: p.reusableWorkflowRef,
    jobWorkflowSha: p.reusableWorkflowSha,
    releaseWorkflowPath: p.callerPath,
    buildWorkflowPath: p.buildPath,
    buildWorkflowBlobSha: p.buildBlob,
    buildJobName: 'Build and test',
    buildRequiredSteps: ['Build', 'Test'],
    artifactName: 'bundle',
    proofPath: 'index.html',
    target: {
      accountId: p.accountId,
      zoneId: p.zoneId,
      routeId: '3'.repeat(32),
      workerName: 'some-existing-worker',
      routePattern: 'legacy-game.progamestore.online/*',
      bindings: ['ASSETS'],
      bindingResources: [{ name: 'ASSETS', type: 'assets' }],
      mainModule: 'worker.js',
      compatibilityDate: '2026-05-01',
      compatibilityFlags: [],
      assetConfig: {
        html_handling: 'auto-trailing-slash',
        not_found_handling: 'single-page-application',
        run_worker_first: false,
      },
    },
  };
  function configSet(registration) {
    config.TRUSTED_PUBLISHER_REGISTRATIONS = JSON.stringify([registration]);
  }
  config.TRUSTED_PUBLISHER_REGISTRATIONS = 'malformed';
  assert.throws(() => ledger.reserve(input), /not admitted/);
  configSet({
    ...staticRegistration,
    gameId: p.gameId,
    target: { ...staticRegistration.target, routePattern: p.routePattern },
  });
  assert.throws(() => ledger.reserve(input), /not admitted/);
  configSet({
    ...staticRegistration,
    target: { ...staticRegistration.target, workerName: p.workerName },
  });
  assert.throws(() => ledger.reserve(input), /not admitted/);
  configSet(staticRegistration);
  const state = ledger.reserve(input);
  const active = begin(ledger, state, 'REPOSITORY').state;
  configSet({ ...staticRegistration, repoId: identity.repoId });
  assert.throws(() => settle(ledger, active, evidence[0]), /not admitted/);
  configSet(staticRegistration);
  assert.equal(settle(ledger, active, evidence[0]).phase, 'PENDING');
});

test('operator independently pins provider account/zone, canonical workflow blobs and reusable pin', () => {
  const { ledger, operator, db } = setup();
  const fields = ['accountId', 'zoneId', 'buildBlob', 'callerBlob', 'reusableWorkflowSha'];
  for (const field of fields) {
    assert.throws(
      () => ledger.reserve({ ...input, [field]: 'f'.repeat(input[field].length) }),
      /operator policy not verified/,
    );
  }
  const original = { ...operator.target };
  operator.target = null;
  assert.throws(() => ledger.reserve(input), /operator policy not verified/);
  operator.target = { ...original, callerBlob: undefined };
  assert.throws(() => ledger.reserve(input), /operator policy not verified/);
  operator.target = { ...original, arbitraryCredential: 'forbidden' };
  assert.throws(() => ledger.reserve(input), /operator policy not verified/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM pending_provision_audit').get().n, 0);
  operator.target = original;
  const first = ledger.reserve(input);
  for (const field of fields) {
    operator.target = { ...original, [field]: 'f'.repeat(input[field].length) };
    assert.throws(() => begin(ledger, first, 'REPOSITORY'), /operator policy not verified/);
  }
  operator.target = original;
  const active = begin(ledger, first, 'REPOSITORY').state;
  operator.target = { ...original, reusableWorkflowSha: 'e'.repeat(40) };
  assert.throws(() => settle(ledger, active, evidence[0]), /operator policy not verified/);
  assert.throws(
    () => ledger.markUncertain(p.gameId, p.creationId, active.revision, active.intent.attemptId),
    /operator policy not verified/,
  );
  operator.target = original;
  assert.deepEqual(ledger.status(p.gameId, p.creationId), active);
  assert.equal(settle(ledger, active, evidence[0]).phase, 'PENDING');
});
