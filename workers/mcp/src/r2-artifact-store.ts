import {
  type ArtifactStoreBackend,
  ArtifactStoreError,
  type ArtifactStoreRecord,
} from './artifact-store.js';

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
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
          value.archiveBase64,
        ) ||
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
