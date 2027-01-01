import { parseArtifactManifest } from './artifact-manifest.js';
import { extractArtifact } from './trusted-artifact.js';

export interface AssetManifestEntry {
  path: string;
  size: number;
  sha256: string;
  contentType: string;
}
export type AssetManifest = AssetManifestEntry[];
export interface ArtifactStore {
  save(id: string, archive: Uint8Array, manifest: AssetManifest): Promise<void>;
  load(
    id: string,
    expectedDigest?: string,
  ): Promise<{ archive: Uint8Array; manifest: AssetManifest }>;
}
export class ArtifactStoreError extends Error {
  readonly code: 'INVALID' | 'MISSING' | 'INTEGRITY' | 'CONFLICT';
  constructor(code: 'INVALID' | 'MISSING' | 'INTEGRITY' | 'CONFLICT') {
    super(`Artifact store: ${code}`);
    this.code = code;
    this.name = 'ArtifactStoreError';
  }
}
export interface ArtifactStoreRecord {
  archive: Uint8Array;
  manifest: AssetManifest;
  archiveSha256: string;
  manifestSha256: string;
}
/** Implementations must provide durable atomic create-if-absent and return independent copies. */
export interface ArtifactStoreBackend {
  create(id: string, record: ArtifactStoreRecord): Promise<boolean>;
  get(id: string): Promise<ArtifactStoreRecord | null>;
}
const idPattern = /^[A-Za-z0-9_-]{1,100}$/;
const policy = { repo: '', repoId: 0, workflowPath: '' };
async function hash(bytes: Uint8Array): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
}
function canonical(manifest: AssetManifest): string {
  if (!Array.isArray(manifest) || manifest.length > 500) throw new ArtifactStoreError('INVALID');
  const entries = manifest
    .map((entry) => {
      if (
        !entry ||
        typeof entry.path !== 'string' ||
        typeof entry.contentType !== 'string' ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        !/^[a-f0-9]{64}$/.test(entry.sha256)
      )
        throw new ArtifactStoreError('INVALID');
      return {
        path: entry.path,
        size: entry.size,
        sha256: entry.sha256,
        contentType: entry.contentType,
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (entries.some((e, i) => i > 0 && e.path === entries[i - 1].path))
    throw new ArtifactStoreError('INVALID');
  return JSON.stringify(entries);
}
async function verifyManifest(archive: Uint8Array, manifestJson: string): Promise<void> {
  const files = await extractArtifact(new Uint8Array(archive).buffer, policy);
  const parsed = await parseArtifactManifest(files);
  const actual = parsed.assets.map((file) => ({
    path: file.path,
    size: file.bytes.length,
    sha256: file.sha256,
    contentType: file.contentType,
  }));
  if (canonical(actual) !== manifestJson) throw new ArtifactStoreError('INTEGRITY');
}
/** Stores one immutable archive and manifest per attempt in an injected durable backend. */
export class VerifiedArtifactStore implements ArtifactStore {
  private readonly backend: ArtifactStoreBackend;
  constructor(backend: ArtifactStoreBackend) {
    this.backend = backend;
  }
  async save(id: string, archive: Uint8Array, manifest: AssetManifest): Promise<void> {
    if (
      !idPattern.test(id) ||
      !(archive instanceof Uint8Array) ||
      !archive.length ||
      archive.length > 20 * 1024 * 1024
    )
      throw new ArtifactStoreError('INVALID');
    const bytes = new Uint8Array(archive);
    const json = canonical(manifest);
    try {
      await verifyManifest(bytes, json);
    } catch {
      throw new ArtifactStoreError('INTEGRITY');
    }
    const record: ArtifactStoreRecord = {
      archive: bytes,
      manifest: JSON.parse(json) as AssetManifest,
      archiveSha256: await hash(bytes),
      manifestSha256: await hash(new TextEncoder().encode(json)),
    };
    if (!(await this.backend.create(id, record))) throw new ArtifactStoreError('CONFLICT');
  }
  async load(
    id: string,
    expectedDigest?: string,
  ): Promise<{ archive: Uint8Array; manifest: AssetManifest }> {
    if (!idPattern.test(id)) throw new ArtifactStoreError('INVALID');
    const record = await this.backend.get(id);
    if (!record) throw new ArtifactStoreError('MISSING');
    try {
      if (
        !(record.archive instanceof Uint8Array) ||
        !record.archive.length ||
        record.archive.length > 20 * 1024 * 1024 ||
        !/^[a-f0-9]{64}$/.test(record.archiveSha256) ||
        !/^[a-f0-9]{64}$/.test(record.manifestSha256)
      )
        throw new Error('Invalid record');
      const bytes = new Uint8Array(record.archive);
      const json = canonical(record.manifest);
      if (
        (await hash(bytes)) !== record.archiveSha256 ||
        (expectedDigest !== undefined && expectedDigest !== `sha256:${record.archiveSha256}`) ||
        (await hash(new TextEncoder().encode(json))) !== record.manifestSha256
      )
        throw new Error('Digest mismatch');
      await verifyManifest(bytes, json);
      return { archive: bytes, manifest: JSON.parse(json) as AssetManifest };
    } catch {
      throw new ArtifactStoreError('INTEGRITY');
    }
  }
}
