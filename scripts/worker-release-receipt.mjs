import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const versionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function event(jsonl, type, worker) {
  const matching = jsonl
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.type === type);
  if (matching.length !== 1 || matching[0].worker_name !== worker || matching[0].version !== 1) {
    throw new Error(`Missing or invalid Wrangler ${type} for ${worker}`);
  }
  return matching[0];
}

export function uploadedVersion(jsonl, worker) {
  const { version_id: versionId } = event(jsonl, 'version-upload', worker);
  if (!versionIdPattern.test(versionId)) throw new Error('Missing or invalid Worker version ID');
  return versionId;
}

export function verifiedReceipt(upload, deploy, worker, sourceCommit, verifiedUrl) {
  const versionId = uploadedVersion(upload, worker);
  const { deployment_id: deploymentId } = event(deploy, 'version-deploy', worker);
  if (!versionIdPattern.test(deploymentId)) throw new Error('Missing or invalid deployment ID');
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) throw new Error('Expected a full commit SHA');
  const url = new URL(verifiedUrl);
  if (url.protocol !== 'https:') throw new Error('Expected an HTTPS public URL');
  return {
    schemaVersion: 1,
    worker,
    sourceCommit,
    versionId,
    deploymentId,
    verifiedUrl: url.href,
    verifiedAt: new Date().toISOString(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, uploadFile, ...args] = process.argv.slice(2);
  const upload = readFileSync(uploadFile, 'utf8');
  if (mode === 'uploaded') {
    console.log(uploadedVersion(upload, args[0]));
  } else if (mode === 'verified') {
    const [deployFile, worker, sha, url] = args;
    const receipt = verifiedReceipt(upload, readFileSync(deployFile, 'utf8'), worker, sha, url);
    console.log(JSON.stringify(receipt, null, 2));
  } else {
    throw new Error('Expected uploaded or verified mode');
  }
}
