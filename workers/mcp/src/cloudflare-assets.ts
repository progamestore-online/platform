import { type ArtifactFile, assetContentType } from './artifact-manifest.js';
import { ProviderPublishError, type ProviderPublishStage } from './provider-publish-error.js';

/** Uploads assets only. The returned token is for a later, separately authorized version upload. */
export async function uploadCloudflareAssets(
  target: { accountId: string; workerName: string },
  token: string,
  assets: ArtifactFile[],
  fetcher: typeof fetch,
  beforeWrite?: () => Promise<void>,
): Promise<string> {
  let stage: ProviderPublishStage = 'ASSET_MANIFEST';
  try {
    if (
      !/^[a-f0-9]{32}$/.test(target.accountId) ||
      !/^[a-z0-9_-]{1,63}$/.test(target.workerName) ||
      !token ||
      !assets.length ||
      assets.length > 500
    )
      throw new Error('Invalid asset upload');
    const manifest: Record<string, { hash: string; size: number }> = {};
    const byHash = new Map<string, { bytes: Uint8Array; contentType: string; sha256: string }>();
    const encode = (bytes: Uint8Array) => {
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192)
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(binary);
    };
    let total = 0;
    for (const asset of assets) {
      if (
        !/^[A-Za-z0-9_./-]{1,240}$/.test(asset.path) ||
        asset.path.split('/').some((part) => !part || part === '.' || part === '..') ||
        !(asset.bytes instanceof Uint8Array) ||
        asset.bytes.length > 5 * 1024 * 1024 ||
        !/^[a-f0-9]{64}$/.test(asset.sha256) ||
        !assetContentType(asset.path) ||
        asset.contentType !== assetContentType(asset.path)
      )
        throw new Error('Invalid asset');
      total += asset.bytes.length;
      if (total > 50 * 1024 * 1024) throw new Error('Assets too large');
      const digest = new Uint8Array(
        await crypto.subtle.digest('SHA-256', new Uint8Array(asset.bytes)),
      );
      const full = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
      if (full !== asset.sha256) throw new Error('Asset digest mismatch');
      const encoded = encode(asset.bytes);
      const filename = asset.path.split('/').pop() ?? '';
      const dot = filename.lastIndexOf('.');
      const extension = dot > 0 ? filename.slice(dot + 1) : '';
      // Cloudflare accepts this truncated SHA-256 of base64 bytes + extension; it is a
      // provider deduplication key, not the independently verified full content digest.
      const providerDigest = new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(encoded + extension)),
      );
      const hash = Array.from(providerDigest.slice(0, 16), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('');
      if (manifest[`/${asset.path}`]) throw new Error('Duplicate asset path');
      const previous = byHash.get(hash);
      if (previous && (previous.sha256 !== full || previous.contentType !== asset.contentType))
        throw new Error('Ambiguous asset hash');
      byHash.set(hash, { bytes: asset.bytes, contentType: asset.contentType, sha256: full });
      manifest[`/${asset.path}`] = { hash, size: asset.bytes.length };
    }
    const base = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/workers`;
    stage = 'ASSET_SESSION';
    if (beforeWrite) await beforeWrite();
    const session = await fetcher(`${base}/scripts/${target.workerName}/assets-upload-session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!session.ok) throw new ProviderPublishError(stage, session.status);
    const body = (await session.json()) as {
      success?: unknown;
      result?: { jwt?: unknown; buckets?: unknown };
    };
    if (
      body.success !== true ||
      typeof body.result?.jwt !== 'string' ||
      !body.result.jwt ||
      !Array.isArray(body.result.buckets)
    )
      throw new Error('Invalid asset session');
    const jwt = body.result.jwt;
    const buckets: unknown[] = body.result.buckets;
    const seen = new Set<string>();
    for (const bucket of buckets) {
      if (!Array.isArray(bucket) || !bucket.length) throw new Error('Invalid asset bucket');
      for (const hash of bucket) {
        if (typeof hash !== 'string' || !byHash.has(hash) || seen.has(hash))
          throw new Error('Invalid asset bucket');
        seen.add(hash);
      }
    }
    if (!buckets.length) return jwt;
    stage = 'ASSET_BUCKET';
    for (let i = 0; i < buckets.length; i++) {
      const form = new FormData();
      for (const hash of buckets[i] as string[]) {
        const file = byHash.get(hash)!;
        form.append(hash, new Blob([encode(file.bytes)], { type: file.contentType }), hash);
      }
      if (beforeWrite) await beforeWrite();
      const response = await fetcher(`${base}/assets/upload?base64=true`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}` },
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (response.status !== (i === buckets.length - 1 ? 201 : 202))
        throw new ProviderPublishError(stage, response.status);
      const upload = (await response.json()) as { success?: unknown; result?: { jwt?: unknown } };
      if (
        upload.success !== true ||
        !upload.result ||
        (i === buckets.length - 1 &&
          (typeof upload.result.jwt !== 'string' || !upload.result.jwt)) ||
        (i !== buckets.length - 1 && upload.result.jwt !== undefined)
      )
        throw new Error('Invalid asset upload response');
      if (i === buckets.length - 1) return upload.result.jwt as string;
    }
    throw new Error('Missing completion token');
  } catch (error) {
    if (error instanceof ProviderPublishError) throw error;
    throw new ProviderPublishError(stage);
  }
}
