import {
  type ArtifactStoreBackend,
  ArtifactStoreError,
  type ArtifactStoreRecord,
} from './artifact-store.js';

// Validate bounded standard base64 in linear time and constant auxiliary space.
// A repeated capturing/grouped regex can overflow V8's regexp stack near the
// publisher's existing archive limit, incorrectly fencing a valid release.
function isCanonicalBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const end = value.length - padding;
  let last = 0;
  for (let i = 0; i < end; i++) {
    const c = value.charCodeAt(i);
    if (c >= 65 && c <= 90) last = c - 65;
    else if (c >= 97 && c <= 122) last = c - 97 + 26;
    else if (c >= 48 && c <= 57) last = c - 48 + 52;
    else if (c === 43) last = 62;
    else if (c === 47) last = 63;
    else return false;
  }
  // btoa emits zero unused bits in the final padded sextet.
  return padding === 0 || (padding === 1 ? (last & 3) === 0 : (last & 15) === 0);
}

/** Stores each immutable attempt as artifact/<attempt-id>.json in the injected bucket. */
export class R2ArtifactStoreBackend implements ArtifactStoreBackend {
  private readonly bucket: R2Bucket;
  constructor(bucket: R2Bucket) {
    this.bucket = bucket;
  }
  private key(id: string): string {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new ArtifactStoreError('INVALID');
    return `artifact/${id}.json`;
  }
  async create(id: string, record: ArtifactStoreRecord): Promise<boolean> {
    const key = this.key(id);
    if (!(record.archive instanceof Uint8Array) || record.archive.length > 20 * 1024 * 1024)
      throw new ArtifactStoreError('INVALID');
    let binary = '';
    for (let i = 0; i < record.archive.length; i += 8192) {
      binary += String.fromCharCode(...record.archive.subarray(i, i + 8192));
    }
    const json = JSON.stringify({
      version: 1,
      archiveBase64: btoa(binary),
      manifest: record.manifest,
      archiveSha256: record.archiveSha256,
      manifestSha256: record.manifestSha256,
    });
    const onlyIf = new Headers({ 'If-None-Match': '*' });
    const result = await this.bucket.put(key, json, {
      onlyIf,
      httpMetadata: { contentType: 'application/json' },
    });
    return result !== null;
  }
  async get(id: string): Promise<ArtifactStoreRecord | null> {
    const object = await this.bucket.get(this.key(id));
    if (object === null) return null;
    try {
      if (object.size > 30 * 1024 * 1024) throw new Error('Record too large');
      const value = await object.json<{
        version?: unknown;
        archiveBase64?: unknown;
        manifest?: unknown;
        archiveSha256?: unknown;
        manifestSha256?: unknown;
      }>();
      if (
        !value ||
        value.version !== 1 ||
        typeof value.archiveBase64 !== 'string' ||
        value.archiveBase64.length > Math.ceil((20 * 1024 * 1024) / 3) * 4 ||
        !isCanonicalBase64(value.archiveBase64) ||
        !Array.isArray(value.manifest) ||
        typeof value.archiveSha256 !== 'string' ||
        typeof value.manifestSha256 !== 'string'
      )
        throw new Error('Invalid record');
      const binary = atob(value.archiveBase64);
      const archive = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) archive[i] = binary.charCodeAt(i);
      return {
        archive,
        manifest: value.manifest,
        archiveSha256: value.archiveSha256,
        manifestSha256: value.manifestSha256,
      };
    } catch {
      throw new ArtifactStoreError('INTEGRITY');
    }
  }
}
