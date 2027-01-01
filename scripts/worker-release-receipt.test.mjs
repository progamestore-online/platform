import assert from 'node:assert/strict';
import test from 'node:test';
import { uploadedVersion, verifiedReceipt } from './worker-release-receipt.mjs';

const worker = 'procanvas-club';
const versionId = '023e105f-2a42-4f8b-a1c1-73f6a2a30c0f';
const deploymentId = '3a84df20-75ff-416d-b2e9-db40219553ad';
const sha = '394b0479a13a5cab1796d2dc35c1e98939cd24f2';
const url = 'https://canvas-club.progamestore.online/';
const upload = JSON.stringify({
  type: 'version-upload',
  version: 1,
  worker_name: worker,
  version_id: versionId,
});
const deploy = JSON.stringify({
  type: 'version-deploy',
  version: 1,
  worker_name: worker,
  deployment_id: deploymentId,
});

test('reads the exact Wrangler upload and records a verified deployment', () => {
  assert.equal(uploadedVersion(upload, worker), versionId);
  const { verifiedAt, ...receipt } = verifiedReceipt(upload, deploy, worker, sha, url);
  assert.ok(Number.isFinite(Date.parse(verifiedAt)));
  assert.deepEqual(receipt, {
    schemaVersion: 1,
    worker,
    sourceCommit: sha,
    versionId,
    deploymentId,
    verifiedUrl: url,
  });
});

test('rejects missing, ambiguous, or unrelated deployment evidence', () => {
  assert.throws(() => uploadedVersion(upload, 'another-game'), /Wrangler version-upload/);
  assert.throws(() => uploadedVersion(`${upload}\n${upload}`, worker), /Wrangler version-upload/);
  assert.throws(
    () => uploadedVersion(upload.replace(versionId, 'invalid ID'), worker),
    /Worker version ID/,
  );
  assert.throws(() => verifiedReceipt(upload, upload, worker, sha, url), /Wrangler version-deploy/);
  assert.throws(() => verifiedReceipt(upload, deploy, worker, 'main', url), /commit SHA/);
});
