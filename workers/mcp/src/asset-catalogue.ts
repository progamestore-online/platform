// Dormant shared catalogue storage, intended for an isolated logical object in
// an existing SQLite Durable Object namespace. No route, binding or auth grant
// is created here. The trusted request adapter MUST supply a verified PGS
// identity resolver (revocation and scoped authorization checked there).
import { z } from 'zod';
import {
  type AssetType,
  assetDigestSchema,
  assetIdSchema,
  assetRevisionSchema,
  assetTitle,
  assetTypeSchema,
  canonicalAssetJson,
  type PublicAssetManifest,
  type PublishCandidate,
  publicAssetManifestSchema,
  publishCandidateSchema,
} from './asset-schema.js';

const MAX_OWNER_REVISIONS = 40;
const MAX_OWNER_CREATION_INTENTS = 4;
const MAX_CREATION_INTENTS = 256;
const CREATION_INTENT_TTL_MS = 5 * 60 * 1000;
const PAGE_SIZE = 24;
type Storage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;
// No public mutation accepts owner identity, game identity or a display name.
export type VerifiedPrincipalResolver = () => Promise<string>;
type AssetRow = {
  asset_id: string;
  owner_id: string;
  type: AssetType;
  seq: number;
  latest_revision: number;
  retired: number;
};
type VersionRow = {
  asset_id: string;
  revision: number;
  candidate_digest: string;
  digest: string;
  manifest: string;
};
type OwnerRow = { creator_alias: string };
type IntentRow = { owner_id: string; candidate_digest: string; expires_at: number };
export type PublishedAsset = {
  manifest: PublicAssetManifest;
  digest: string;
};
export type PublicAssetSummary = {
  assetId: string;
  revision: number;
  creatorAlias: string;
  type: AssetType;
  title: string;
  publishedAt: string;
  digest: string;
};
export type OwnerAssetSummary = PublicAssetSummary & { retired: boolean };
const listFilter = z.strictObject({
  type: assetTypeSchema.optional(),
  kind: z
    .string()
    .regex(/^[A-Za-z -]{1,40}$/)
    .optional(),
  before: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
const confirmPublishInput = z.strictObject({
  candidate: publishCandidateSchema,
  expectedCandidateDigest: assetDigestSchema,
  confirm: z.literal(true),
});
const assetRef = z.strictObject({ assetId: assetIdSchema, revision: assetRevisionSchema });
const retireInput = z.strictObject({
  assetId: assetIdSchema,
  expectedRevision: assetRevisionSchema,
  expectedDigest: assetDigestSchema,
  confirm: z.literal(true),
});

export async function assetDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalAssetJson(value));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

// Private candidate integrity is bound to the verified subject, but a hash is
// not an authorization token: first publication ALSO requires the private,
// server-issued creation intent in SQLite. No public digest uses the subject.
function privateCandidateDigest(owner: string, candidate: PublishCandidate): Promise<string> {
  return assetDigest({ purpose: 'pgs-shared-asset-publish-v1', owner, candidate });
}

function id(): string {
  return `asset-${crypto.randomUUID().replaceAll('-', '')}`;
}

async function decodePublic(row: VersionRow): Promise<PublishedAsset> {
  // Parse and hash on read, not a cast or a public projection of a private SQL row.
  const manifest = publicAssetManifestSchema.parse(JSON.parse(row.manifest));
  if (
    manifest.assetId !== row.asset_id ||
    manifest.revision !== row.revision ||
    (await assetDigest(manifest)) !== row.digest
  ) {
    throw new Error('Asset integrity check failed');
  }
  return { manifest, digest: row.digest };
}

async function publicSummary(row: VersionRow): Promise<PublicAssetSummary> {
  const { manifest, digest } = await decodePublic(row);
  return {
    assetId: manifest.assetId,
    revision: manifest.revision,
    creatorAlias: manifest.creatorAlias,
    type: manifest.content.type,
    title: assetTitle(manifest.content),
    publishedAt: manifest.publishedAt,
    digest,
  };
}

export class AssetCatalogue {
  private readonly storage: Storage;
  private readonly resolvePrincipal?: VerifiedPrincipalResolver;
  private readonly clock: () => number;
  constructor(storage: Storage, resolvePrincipal?: VerifiedPrincipalResolver, clock = Date.now) {
    this.storage = storage;
    this.resolvePrincipal = resolvePrincipal;
    this.clock = clock;
  }

  private now(): number {
    const now = this.clock();
    if (
      !Number.isSafeInteger(now) ||
      now < 0 ||
      now > Number.MAX_SAFE_INTEGER - CREATION_INTENT_TTL_MS
    )
      throw new Error('Catalogue clock unavailable');
    return now;
  }

  /** Idempotent schema setup, lazy on this logical object's first use. */
  private initialise() {
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS shared_asset_owners (
      owner_id TEXT PRIMARY KEY NOT NULL,
      creator_alias TEXT UNIQUE NOT NULL
    )`);
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS shared_assets (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT UNIQUE NOT NULL, owner_id TEXT NOT NULL,
      type TEXT NOT NULL, kind TEXT NOT NULL,
      latest_revision INTEGER NOT NULL, retired INTEGER NOT NULL DEFAULT 0
    )`);
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS shared_asset_versions (
      asset_id TEXT NOT NULL, revision INTEGER NOT NULL,
      candidate_digest TEXT NOT NULL, digest TEXT NOT NULL, manifest TEXT NOT NULL,
      PRIMARY KEY (asset_id, revision)
    )`);
    // This private reservation stores only the randomly issued ID, verified
    // subject, candidate digest and expiry. It is not a draft or public asset.
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS shared_asset_creation_intents (
      asset_id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL,
      candidate_digest TEXT NOT NULL, expires_at INTEGER NOT NULL
    )`);
    this.storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS shared_asset_intents_owner ON shared_asset_creation_intents (owner_id, expires_at)',
    );
    this.storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS shared_asset_intents_expiry ON shared_asset_creation_intents (expires_at)',
    );
    this.storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS shared_assets_discovery ON shared_assets (retired, type, seq)',
    );
    this.storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS shared_assets_owner ON shared_assets (owner_id, seq)',
    );
  }

  private async principal(): Promise<string> {
    const subject = await this.resolvePrincipal?.();
    if (
      typeof subject !== 'string' ||
      !subject ||
      subject.length > 128 ||
      !/^[A-Za-z0-9_.:@|/-]+$/.test(subject)
    )
      throw new Error('Verified creator required');
    return subject;
  }

  private asset(assetId: string): AssetRow | null {
    return (
      this.storage.sql
        .exec<AssetRow>(
          'SELECT asset_id, owner_id, type, latest_revision, retired, seq FROM shared_assets WHERE asset_id = ?',
          assetId,
        )
        .toArray()[0] ?? null
    );
  }

  private version(assetId: string, revision: number): VersionRow | null {
    return (
      this.storage.sql
        .exec<VersionRow>(
          'SELECT asset_id, revision, candidate_digest, digest, manifest FROM shared_asset_versions WHERE asset_id = ? AND revision = ?',
          assetId,
          revision,
        )
        .toArray()[0] ?? null
    );
  }

  private requireOwned(asset: AssetRow | null, owner: string): AssetRow {
    // Missing and foreign records deliberately return the same error.
    if (!asset || asset.owner_id !== owner) throw new Error('Asset unavailable');
    return asset;
  }

  private reserveCreation(candidate: PublishCandidate, owner: string, digest: string): number {
    return this.storage.transactionSync(() => {
      const now = this.now();
      this.storage.sql.exec('DELETE FROM shared_asset_creation_intents WHERE expires_at <= ?', now);
      const count =
        this.storage.sql
          .exec<{ count: number }>(
            'SELECT COUNT(*) AS count FROM shared_asset_creation_intents WHERE owner_id = ?',
            owner,
          )
          .toArray()[0]?.count ?? 0;
      const total =
        this.storage.sql
          .exec<{ count: number }>('SELECT COUNT(*) AS count FROM shared_asset_creation_intents')
          .toArray()[0]?.count ?? 0;
      if (count >= MAX_OWNER_CREATION_INTENTS || total >= MAX_CREATION_INTENTS)
        throw new Error(
          'Creation intent limit reached; wait for expiry or confirm an existing intent',
        );
      const { current, prior } = this.checkCandidate(candidate, owner, digest);
      if (current || prior || candidate.expectedRevision !== 0)
        throw new Error('Asset unavailable');
      const expiresAt = now + CREATION_INTENT_TTL_MS;
      this.storage.sql.exec(
        'INSERT INTO shared_asset_creation_intents (asset_id, owner_id, candidate_digest, expires_at) VALUES (?, ?, ?, ?)',
        candidate.assetId,
        owner,
        digest,
        expiresAt,
      );
      return expiresAt;
    });
  }

  /** Called only within the same SQL transaction as the first publication. */
  private requireCreationIntent(candidate: PublishCandidate, owner: string, digest: string) {
    const intent = this.storage.sql
      .exec<IntentRow>(
        'SELECT owner_id, candidate_digest, expires_at FROM shared_asset_creation_intents WHERE asset_id = ?',
        candidate.assetId,
      )
      .toArray()[0];
    if (
      candidate.expectedRevision !== 0 ||
      !intent ||
      intent.owner_id !== owner ||
      intent.candidate_digest !== digest ||
      intent.expires_at <= this.now()
    ) {
      // Do not disclose whether a foreign creator's reservation exists.
      throw new Error('Creation intent unavailable or expired; prepare again');
    }
  }

  private checkCandidate(candidate: PublishCandidate, owner: string, digest: string) {
    const current = this.asset(candidate.assetId);
    if (current) this.requireOwned(current, owner);
    const revision = candidate.expectedRevision + 1;
    if (current && current.type !== candidate.content.type)
      throw new Error('Asset type is immutable');
    const prior = this.version(candidate.assetId, revision);
    if (prior) {
      if (!current) throw new Error('Asset integrity check failed');
      if (prior.candidate_digest !== digest) throw new Error('Asset revision is immutable');
      return { current, prior };
    }
    if ((current?.latest_revision ?? 0) !== candidate.expectedRevision || current?.retired)
      throw new Error('Asset changed or retired; prepare again');
    const count =
      this.storage.sql
        .exec<{ count: number }>(
          'SELECT COUNT(*) AS count FROM shared_asset_versions v JOIN shared_assets a ON a.asset_id = v.asset_id WHERE a.owner_id = ?',
          owner,
        )
        .toArray()[0]?.count ?? 0;
    if (count >= MAX_OWNER_REVISIONS) throw new Error('Creator catalogue revision limit reached');
    return { current, prior: null };
  }

  /** First creation receives a random ID; updates explicitly pin the old revision. */
  async preparePublish(input: unknown) {
    const owner = await this.principal();
    this.initialise();
    const parsed = publishCandidateSchema
      .extend({ assetId: assetIdSchema.optional() })
      .parse(input);
    if (!parsed.assetId && parsed.expectedRevision !== 0)
      throw new Error('Asset ID required for update');
    // Caller-specified IDs are for existing owned assets only. An absent ID
    // is the only way to ask the server to issue a creation reservation.
    if (parsed.assetId) this.requireOwned(this.asset(parsed.assetId), owner);
    const candidate = publishCandidateSchema.parse({ ...parsed, assetId: parsed.assetId ?? id() });
    const expectedCandidateDigest = await privateCandidateDigest(owner, candidate);
    if (!parsed.assetId) {
      const expiresAt = this.reserveCreation(candidate, owner, expectedCandidateDigest);
      return { candidate, expectedCandidateDigest, alreadyPublished: false, expiresAt };
    }
    const { prior } = this.checkCandidate(candidate, owner, expectedCandidateDigest);
    return { candidate, expectedCandidateDigest, alreadyPublished: prior !== null };
  }

  /** Exact confirmed candidate; ownership, CAS and quota rechecked atomically. */
  async confirmPublish(input: unknown) {
    const owner = await this.principal();
    const { candidate, expectedCandidateDigest } = confirmPublishInput.parse(input);
    if ((await privateCandidateDigest(owner, candidate)) !== expectedCandidateDigest)
      throw new Error('Candidate confirmation mismatch');
    this.initialise();
    // WebCrypto runs outside the synchronous SQL transaction. If a concurrent
    // first publication assigned the owner's alias while hashing, re-read the
    // alias and retry once; the full candidate CAS still runs inside SQL.
    for (let attempt = 0; attempt < 2; attempt++) {
      const storedAlias = this.storage.sql
        .exec<OwnerRow>('SELECT creator_alias FROM shared_asset_owners WHERE owner_id = ?', owner)
        .toArray()[0]?.creator_alias;
      const alias =
        storedAlias ?? `Creator-${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
      const manifest = publicAssetManifestSchema.parse({
        assetId: candidate.assetId,
        revision: candidate.expectedRevision + 1,
        creatorAlias: alias,
        publishedAt: new Date().toISOString(),
        content: candidate.content,
      });
      const digest = await assetDigest(manifest);
      const result = this.storage.transactionSync(() => {
        const { current, prior } = this.checkCandidate(candidate, owner, expectedCandidateDigest);
        if (prior) return { row: prior, alreadyPublished: true };
        if (!current) this.requireCreationIntent(candidate, owner, expectedCandidateDigest);
        const actualAlias = this.storage.sql
          .exec<OwnerRow>('SELECT creator_alias FROM shared_asset_owners WHERE owner_id = ?', owner)
          .toArray()[0]?.creator_alias;
        if (actualAlias && actualAlias !== alias) return null;
        if (!actualAlias) {
          this.storage.sql.exec(
            'INSERT INTO shared_asset_owners (owner_id, creator_alias) VALUES (?, ?)',
            owner,
            alias,
          );
        }
        if (current) {
          this.storage.sql.exec(
            'UPDATE shared_assets SET latest_revision = ?, kind = ? WHERE asset_id = ? AND owner_id = ? AND latest_revision = ? AND retired = 0',
            manifest.revision,
            candidate.content.kind,
            candidate.assetId,
            owner,
            candidate.expectedRevision,
          );
        } else {
          this.storage.sql.exec(
            'INSERT INTO shared_assets (asset_id, owner_id, type, kind, latest_revision) VALUES (?, ?, ?, ?, ?)',
            candidate.assetId,
            owner,
            candidate.content.type,
            candidate.content.kind,
            manifest.revision,
          );
        }
        const row = {
          asset_id: candidate.assetId,
          revision: manifest.revision,
          candidate_digest: expectedCandidateDigest,
          digest,
          manifest: canonicalAssetJson(manifest),
        };
        this.storage.sql.exec(
          'INSERT INTO shared_asset_versions (asset_id, revision, candidate_digest, digest, manifest) VALUES (?, ?, ?, ?, ?)',
          row.asset_id,
          row.revision,
          row.candidate_digest,
          row.digest,
          row.manifest,
        );
        if (!current) {
          // Consume the exact intent atomically. An insertion failure rolls
          // back both publication and consumption; committed retries use the
          // immutable version above and do not require a still-live intent.
          this.storage.sql.exec(
            'DELETE FROM shared_asset_creation_intents WHERE asset_id = ? AND owner_id = ? AND candidate_digest = ?',
            candidate.assetId,
            owner,
            expectedCandidateDigest,
          );
        }
        return { row, alreadyPublished: false };
      });
      if (result)
        return { ...(await decodePublic(result.row)), alreadyPublished: result.alreadyPublished };
    }
    throw new Error('Creator alias changed; prepare again');
  }

  /** Exact immutable public pin; retirement does not erase earlier references. */
  async get(input: unknown): Promise<PublishedAsset | null> {
    const { assetId, revision } = assetRef.parse(input);
    this.initialise();
    const row = this.version(assetId, revision);
    return row ? decodePublic(row) : null;
  }

  /** Discovery returns only active public summaries, never owner identifiers. */
  async list(input: unknown = {}): Promise<{ assets: PublicAssetSummary[]; next: number | null }> {
    const filter = listFilter.parse(input);
    this.initialise();
    const where = ['a.retired = 0'];
    const args: (number | string)[] = [];
    if (filter.type) {
      where.push('a.type = ?');
      args.push(filter.type);
    }
    if (filter.kind) {
      where.push('a.kind = ?');
      args.push(filter.kind);
    }
    if (filter.before !== undefined) {
      where.push('a.seq < ?');
      args.push(filter.before);
    }
    const rows = this.storage.sql
      .exec<VersionRow & { seq: number }>(
        `SELECT v.asset_id, v.revision, v.candidate_digest, v.digest, v.manifest, a.seq
       FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id = a.asset_id AND v.revision = a.latest_revision
       WHERE ${where.join(' AND ')} ORDER BY a.seq DESC LIMIT ?`,
        ...args,
        PAGE_SIZE + 1,
      )
      .toArray();
    const page = rows.slice(0, PAGE_SIZE);
    return {
      assets: await Promise.all(page.map(publicSummary)),
      next: rows.length > PAGE_SIZE ? (page.at(-1)?.seq ?? null) : null,
    };
  }

  /** Owner-scoped inventory; mutable retirement flag is not part of immutable public manifest. */
  async listMine(
    input: unknown = {},
  ): Promise<{ assets: OwnerAssetSummary[]; next: number | null }> {
    const owner = await this.principal();
    const { before } = z.strictObject({ before: listFilter.shape.before }).parse(input);
    this.initialise();
    const rows = this.storage.sql
      .exec<VersionRow & { retired: number; seq: number }>(
        `SELECT v.asset_id, v.revision, v.candidate_digest, v.digest, v.manifest, a.retired, a.seq
       FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id = a.asset_id AND v.revision = a.latest_revision
       WHERE a.owner_id = ? AND a.seq < ? ORDER BY a.seq DESC LIMIT ?`,
        owner,
        before ?? Number.MAX_SAFE_INTEGER,
        PAGE_SIZE + 1,
      )
      .toArray();
    const page = rows.slice(0, PAGE_SIZE);
    return {
      assets: await Promise.all(
        page.map(async (row) => ({ ...(await publicSummary(row)), retired: row.retired === 1 })),
      ),
      next: rows.length > PAGE_SIZE ? (page.at(-1)?.seq ?? null) : null,
    };
  }

  async prepareRetire(input: unknown) {
    const owner = await this.principal();
    const { assetId } = z.strictObject({ assetId: assetIdSchema }).parse(input);
    this.initialise();
    const current = this.requireOwned(this.asset(assetId), owner);
    const version = this.version(assetId, current.latest_revision);
    if (!version) throw new Error('Asset integrity check failed');
    await decodePublic(version);
    return {
      assetId,
      expectedRevision: current.latest_revision,
      expectedDigest: version.digest,
      alreadyRetired: current.retired === 1,
    };
  }

  async confirmRetire(input: unknown) {
    const owner = await this.principal();
    const { assetId, expectedRevision, expectedDigest } = retireInput.parse(input);
    this.initialise();
    this.requireOwned(this.asset(assetId), owner);
    const observed = this.version(assetId, expectedRevision);
    if (!observed || observed.digest !== expectedDigest)
      throw new Error('Asset changed; prepare retirement again');
    await decodePublic(observed);
    return this.storage.transactionSync(() => {
      const current = this.requireOwned(this.asset(assetId), owner);
      const version = this.version(assetId, current.latest_revision);
      if (
        !version ||
        current.latest_revision !== expectedRevision ||
        version.digest !== expectedDigest ||
        version.manifest !== observed.manifest
      )
        throw new Error('Asset changed; prepare retirement again');
      if (current.retired) return { retired: true, alreadyRetired: true };
      this.storage.sql.exec(
        'UPDATE shared_assets SET retired = 1 WHERE asset_id = ? AND owner_id = ?',
        assetId,
        owner,
      );
      return { retired: true, alreadyRetired: false };
    });
  }
}
