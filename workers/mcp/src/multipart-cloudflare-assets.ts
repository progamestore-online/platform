// Dormant existing-Worker asset session transport. No live route or provider
// integration. Requires internally verified registry, durable attempt/fence,
// fresh provider target/binding preflight, and retained-media policy.

import { z } from 'zod';
import {
  multipartContentType,
  multipartLimits,
  openStagedMultipart,
} from './multipart-artifact.js';

const MiB = 1024 * 1024;
const fullHash = z.string().regex(/^[a-f0-9]{64}$/);
const providerHash = z.string().regex(/^[a-f0-9]{32}$/);
const retainedFile = z.strictObject({
  path: z.string().startsWith('assets/'),
  size: z.number().int().min(0).max(multipartLimits.file),
  sha256: fullHash,
});
const retainedPolicy = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({
    mode: z.literal('required'),
    files: z.array(retainedFile).min(1).max(multipartLimits.files),
  }),
]);
const limits = Object.freeze({
  bucketFiles: 500,
  bucketBytes: 12 * MiB,
  response: 2 * MiB,
  jwt: 16 * 1024,
});
const sessionSchema = z.object({
  success: z.literal(true),
  result: z.object({
    jwt: z.string().min(1).max(limits.jwt),
    buckets: z
      .array(z.array(providerHash).min(1).max(limits.bucketFiles))
      .max(multipartLimits.files),
  }),
});
const resultSchema = z.object({
  success: z.literal(true),
  result: z.object({ jwt: z.string().min(1).max(limits.jwt).optional() }),
});
const encode = (bytes: Uint8Array) => {
  let value = '';
  for (let offset = 0; offset < bytes.length; offset += 8192)
    value += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(value);
};
const hash = async (bytes: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
export async function multipartProviderHash(path: string, bytes: Uint8Array) {
  // Cloudflare official TS SDK example and existing verified publisher use
  // SHA-256(base64(bytes)+extension) truncated to 32 hex characters. Wrangler
  // BLAKE3 is an optional dedup interoperability convention, not required.
  // Never confuse this key with the full independent content checksum.
  const filename = path.split('/').at(-1)!;
  const dot = filename.lastIndexOf('.');
  return (
    await hash(new TextEncoder().encode(encode(bytes) + (dot > 0 ? filename.slice(dot + 1) : '')))
  ).slice(0, 32);
}
async function responseJson(response: Response) {
  if (!response.body) throw new Error('Asset session response missing');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limits.response) {
        await reader.cancel();
        throw new Error('Asset session response too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(all));
}
interface Asset {
  path: string;
  size: number;
  sha256: string;
  contentType: string;
  hash: string;
}
type StagedInput = Parameters<typeof openStagedMultipart>[0];
export interface MultipartAssetAuthority {
  accountId: string;
  workerName: string;
  attemptId: string;
  sourceSha: string;
  expiresAt: number;
  // Internal adapter must independently verify the exact fenced attempt,
  // registered target/bindings and current main. Never supply from caller input.
  assertCurrent: (
    expected: Readonly<{
      accountId: string;
      workerName: string;
      attemptId: string;
      sourceSha: string;
    }>,
  ) => Promise<boolean>;
  retained: unknown;
}
export async function uploadMultipartCloudflareAssets(input: {
  staged: StagedInput;
  authority: MultipartAssetAuthority;
  token: string;
  fetcher: typeof fetch;
}) {
  const { authority, token, fetcher } = input;
  const exact = Object.freeze({
    accountId: authority.accountId,
    workerName: authority.workerName,
    attemptId: authority.attemptId,
    sourceSha: authority.sourceSha,
  });
  const expiresAt = authority.expiresAt;
  if (
    !/^[a-f0-9]{32}$/.test(exact.accountId) ||
    !/^\w[\w-]{0,62}$/.test(exact.workerName) ||
    !/^[a-z0-9_-]+$/.test(exact.workerName) ||
    !token ||
    !Number.isSafeInteger(expiresAt) ||
    exact.attemptId !== input.staged.attemptId
  )
    throw new Error('Asset target authority rejected');
  const check = async () => {
    if (
      Date.now() >= expiresAt ||
      (await authority.assertCurrent(exact)) !== true ||
      Date.now() >= expiresAt
    )
      throw new Error('Asset attempt expired or target drift');
  };
  await check();
  const staged = await openStagedMultipart(input.staged);
  if (staged.summary.sourceSha !== exact.sourceSha || staged.summary.attemptId !== exact.attemptId)
    throw new Error('Asset source authority mismatch');
  const retained = retainedPolicy.parse(authority.retained);
  if (retained.mode === 'required') {
    const seen = new Set<string>();
    const byPath = new Map(staged.files.map((f) => [f.path, f]));
    for (const file of retained.files) {
      const actual = byPath.get(file.path);
      if (
        seen.has(file.path) ||
        !multipartContentType(file.path) ||
        !actual ||
        actual.size !== file.size ||
        actual.sha256 !== file.sha256
      )
        throw new Error('Required retained asset absent or mismatched');
      seen.add(file.path);
    }
  }
  const manifest: Record<string, { hash: string; size: number }> = Object.create(null);
  const byHash = new Map<string, Asset>();
  await staged.walk(undefined, async (file, bytes) => {
    if (!file.path.startsWith('assets/')) return;
    const contentType = multipartContentType(file.path)!;
    const key = await multipartProviderHash(file.path, bytes);
    if ((await hash(bytes)) !== file.sha256) throw new Error('Asset checksum mismatch');
    const previous = byHash.get(key);
    if (
      previous &&
      (previous.sha256 !== file.sha256 ||
        previous.size !== file.size ||
        previous.contentType !== contentType)
    )
      throw new Error('Ambiguous provider hash');
    if (!previous) byHash.set(key, { ...file, contentType, hash: key });
    const path = `/${file.path.slice(7)}`;
    if (Object.hasOwn(manifest, path)) throw new Error('Duplicate asset path');
    manifest[path] = { hash: key, size: file.size };
  });
  if (!byHash.size) throw new Error('No assets');
  const base = `https://api.cloudflare.com/client/v4/accounts/${exact.accountId}/workers`;
  await check();
  const session = await fetcher(`${base}/scripts/${exact.workerName}/assets-upload-session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ manifest }),
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!session.ok || session.redirected) throw new Error('Asset session rejected');
  const { jwt, buckets } = sessionSchema.parse(await responseJson(session)).result;
  const seen = new Set<string>();
  // Validate every requested bucket before sending even one byte. Never split
  // a provider bucket or access arbitrary URLs. Bound total wire payload per
  // batch; a larger provider bucket needs an explicitly reviewed strategy.
  for (const bucket of buckets) {
    let size = 4096; // conservative multipart framing budget
    for (const key of bucket) {
      const asset = byHash.get(key);
      if (!asset || seen.has(key)) throw new Error('Unknown or duplicate provider hash');
      seen.add(key);
      size += Math.ceil(asset.size / 3) * 4 + 512;
    }
    if (size > limits.bucketBytes) throw new Error('Provider bucket exceeds wire bound');
  }
  if (!buckets.length) {
    await check();
    return { jwt, manifest };
  }
  for (const [i, bucket] of buckets.entries()) {
    await check();
    const paths = new Map(bucket.map((key) => [byHash.get(key)!.path, byHash.get(key)!]));
    const form = new FormData();
    let count = 0;
    await staged.walk(new Set(paths.keys()), async (file, bytes) => {
      const expected = paths.get(file.path)!;
      if (
        expected.sha256 !== file.sha256 ||
        expected.size !== bytes.length ||
        (await hash(bytes)) !== expected.sha256 ||
        (await multipartProviderHash(file.path, bytes)) !== expected.hash
      )
        throw new Error('Asset upload checksum mismatch');
      form.append(
        expected.hash,
        new Blob([encode(bytes)], { type: expected.contentType }),
        expected.hash,
      );
      count++;
    });
    if (count !== bucket.length) throw new Error('Missing provider asset bytes');
    await check();
    const response = await fetcher(`${base}/assets/upload?base64=true`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}` },
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    const last = i === buckets.length - 1;
    if (response.redirected || response.status !== (last ? 201 : 202))
      throw new Error('Asset bucket rejected');
    const result = resultSchema.parse(await responseJson(response)).result;
    if (last !== Boolean(result.jwt)) throw new Error('Asset completion token mismatch');
    if (last) {
      await check();
      return { jwt: result.jwt!, manifest };
    }
  }
  throw new Error('Asset completion absent');
}
