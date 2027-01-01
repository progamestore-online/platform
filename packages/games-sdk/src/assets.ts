/** Read-only shared catalogue pilot. No authoring, credentials or configurable URL. */
export const SHARED_ASSET_ENDPOINT = 'https://mcp.progamestore.online/v1/assets';
const MAX_CONTENT_BYTES = 512 * 1024;
const MAX_PIN_RESPONSE_BYTES = MAX_CONTENT_BYTES + 4096;
const MAX_PAGE_RESPONSE_BYTES = 64 * 1024;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 12;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_IN_FLIGHT = 8;
const MAX_LISTS_IN_FLIGHT = 2;
const REQUEST_TIMEOUT_MS = 8000;

const assetTypes = ['venue', 'vehicle', 'furniture', 'accessory'] as const;
const shapes = [
  'box',
  'sphere',
  'cylinder',
  'torus',
  'arch',
  'column',
  'sofa',
  'chandelier',
  'plant',
  'rug',
  'window',
  'table',
  'lamp',
  'mesh',
] as const;
const finishes = ['matte', 'wood', 'marble', 'metal', 'velvet', 'glass'] as const;
const venueThemes = [
  'Victorian',
  'Mid-century',
  'Art Deco',
  'Modern',
  'Parisian',
  'Minimalist',
  'Garden',
  'Japanese',
] as const;
const venueKinds = [
  'Hotel lobby',
  'Café',
  'Restaurant',
  'Gallery',
  'Studio',
  'Boutique',
  'Garden',
] as const;
const vehicles = ['Car', 'Van', 'Scooter'] as const;
const furniture = ['Chair', 'Sofa', 'Table', 'Lamp', 'Shelf'] as const;
const accessories = ['Bag', 'Glasses', 'Decoration'] as const;
type Vec3 = [number, number, number];
export type SharedAssetType = (typeof assetTypes)[number];

export interface SharedAssetGeometry {
  shape: (typeof shapes)[number];
  at: Vec3;
  size: Vec3;
  rotation?: Vec3;
  color: string;
  finish: (typeof finishes)[number];
  vertices?: number[];
  triangles?: number[];
}
interface OriginalContent {
  schemaVersion: 1;
  provenance: { origin: 'creator-original'; permission: 'pgs-reuse-permitted' };
  objects: SharedAssetGeometry[];
}
export type SharedAssetContent = OriginalContent &
  (
    | {
        type: 'venue';
        theme: (typeof venueThemes)[number];
        kind: (typeof venueKinds)[number];
        background: string;
        lighting?: { at: Vec3; color: string; intensity: number; distance: number }[];
      }
    | { type: 'vehicle'; kind: (typeof vehicles)[number] }
    | { type: 'furniture'; kind: (typeof furniture)[number] }
    | { type: 'accessory'; kind: (typeof accessories)[number] }
  );
/** Persist all three values together. Never resolve an existing placement to latest. */
export interface SharedAssetPin {
  assetId: string;
  revision: number;
  digest: string;
}
export interface SharedAssetManifest {
  assetId: string;
  revision: number;
  creatorAlias: string;
  publishedAt: string;
  content: SharedAssetContent;
}
export interface SharedAsset {
  manifest: SharedAssetManifest;
  digest: string;
}
export interface SharedAssetSummary extends SharedAssetPin {
  creatorAlias: string;
  type: SharedAssetType;
  title: string;
  publishedAt: string;
}
export interface SharedAssetPage {
  assets: SharedAssetSummary[];
  next: number | null;
}
export interface SharedAssetFilter {
  type?: SharedAssetType;
  kind?: string;
  before?: number;
}
export type SharedAssetRead<T> =
  | { status: 'ok' | 'cached'; value: T }
  | { status: 'disabled' | 'not-found' | 'unavailable' | 'invalid' };
export interface SharedAssetCatalogueClient {
  list(filter?: SharedAssetFilter): Promise<SharedAssetRead<SharedAssetPage>>;
  get(pin: SharedAssetPin): Promise<SharedAssetRead<SharedAsset>>;
  /** Discard public cache, e.g. when abandoning a game or disabling its pilot. */
  clearCache(): void;
}
export interface SharedAssetCatalogueOptions {
  /** Must be explicitly true; server pilot activation and app approval happen separately. */
  enabled?: boolean;
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function exact(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is RecordValue {
  return (
    record(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}
function oneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === 'string' && values.some((item) => item === value);
}
function finite(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function vec(value: unknown, min: number, max: number): value is Vec3 {
  return (
    Array.isArray(value) && value.length === 3 && value.every((item) => finite(item, min, max))
  );
}
function color(value: unknown): value is string {
  return typeof value === 'string' && /^#[a-f0-9]{6}$/i.test(value);
}
function assetId(value: unknown): value is string {
  return typeof value === 'string' && /^asset-[a-f0-9]{32}$/.test(value);
}
function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 20;
}
function digest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}
function creatorAlias(value: unknown): value is string {
  return typeof value === 'string' && /^Creator-[a-f0-9]{24}$/.test(value);
}
function publishedAt(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}
function cursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function shape(value: unknown): value is SharedAssetGeometry {
  if (
    !exact(
      value,
      ['shape', 'at', 'size', 'color', 'finish'],
      ['rotation', 'vertices', 'triangles'],
    ) ||
    !oneOf(value.shape, shapes) ||
    !vec(value.at, -15, 15) ||
    !vec(value.size, 0.005, 20) ||
    !color(value.color) ||
    !oneOf(value.finish, finishes) ||
    (Object.hasOwn(value, 'rotation') && !vec(value.rotation, -360, 360))
  )
    return false;
  if (value.shape !== 'mesh')
    return !Object.hasOwn(value, 'vertices') && !Object.hasOwn(value, 'triangles');
  const vertices = value.vertices;
  const triangles = value.triangles;
  return (
    Array.isArray(vertices) &&
    vertices.length >= 9 &&
    vertices.length <= 12000 &&
    vertices.length % 3 === 0 &&
    vertices.every((item) => finite(item, -10, 10)) &&
    Array.isArray(triangles) &&
    triangles.length >= 3 &&
    triangles.length <= 24000 &&
    triangles.length % 3 === 0 &&
    triangles.every((item) => Number.isInteger(item) && item >= 0 && item < vertices.length / 3)
  );
}
function light(value: unknown): boolean {
  return (
    exact(value, ['at', 'color', 'intensity', 'distance']) &&
    vec(value.at, -15, 15) &&
    color(value.color) &&
    finite(value.intensity, 0, 6) &&
    finite(value.distance, 1, 15)
  );
}
function content(value: unknown): value is SharedAssetContent {
  if (!record(value) || !oneOf(value.type, assetTypes)) return false;
  const common = ['schemaVersion', 'provenance', 'objects', 'type', 'kind'];
  if (value.type === 'venue') {
    if (
      !exact(value, [...common, 'theme', 'background'], ['lighting']) ||
      !oneOf(value.theme, venueThemes) ||
      !oneOf(value.kind, venueKinds) ||
      !color(value.background) ||
      (Object.hasOwn(value, 'lighting') &&
        (!Array.isArray(value.lighting) ||
          value.lighting.length > 6 ||
          !value.lighting.every(light)))
    )
      return false;
  } else if (
    !exact(value, common) ||
    (value.type === 'vehicle' && !oneOf(value.kind, vehicles)) ||
    (value.type === 'furniture' && !oneOf(value.kind, furniture)) ||
    (value.type === 'accessory' && !oneOf(value.kind, accessories))
  )
    return false;
  if (
    value.schemaVersion !== 1 ||
    !exact(value.provenance, ['origin', 'permission']) ||
    value.provenance.origin !== 'creator-original' ||
    value.provenance.permission !== 'pgs-reuse-permitted' ||
    !Array.isArray(value.objects) ||
    value.objects.length < 1 ||
    value.objects.length > 240 ||
    !value.objects.every(shape)
  )
    return false;
  const vertices = value.objects.reduce(
    (sum, object) => sum + (object.vertices?.length ?? 0) / 3,
    0,
  );
  const faces = value.objects.reduce((sum, object) => sum + (object.triangles?.length ?? 0) / 3, 0);
  return (
    vertices <= 8000 &&
    faces <= 12000 &&
    new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_CONTENT_BYTES
  );
}
function isPin(value: unknown): value is SharedAssetPin {
  return (
    exact(value, ['assetId', 'revision', 'digest']) &&
    assetId(value.assetId) &&
    revision(value.revision) &&
    digest(value.digest)
  );
}
function isManifest(value: unknown): value is SharedAssetManifest {
  return (
    exact(value, ['assetId', 'revision', 'creatorAlias', 'publishedAt', 'content']) &&
    assetId(value.assetId) &&
    revision(value.revision) &&
    creatorAlias(value.creatorAlias) &&
    publishedAt(value.publishedAt) &&
    content(value.content)
  );
}
function titleKind(type: SharedAssetType, title: unknown): string | null {
  if (typeof title !== 'string') return null;
  switch (type) {
    case 'venue':
      for (const theme of venueThemes)
        for (const kind of venueKinds) if (title === `${theme} ${kind}`) return kind;
      return null;
    case 'vehicle':
      return oneOf(title, vehicles) ? title : null;
    case 'furniture':
      return oneOf(title, furniture) ? title : null;
    case 'accessory':
      return oneOf(title, accessories) ? title : null;
  }
}
function isSummary(value: unknown): value is SharedAssetSummary {
  return (
    exact(value, [
      'assetId',
      'revision',
      'digest',
      'creatorAlias',
      'type',
      'title',
      'publishedAt',
    ]) &&
    assetId(value.assetId) &&
    revision(value.revision) &&
    digest(value.digest) &&
    creatorAlias(value.creatorAlias) &&
    oneOf(value.type, assetTypes) &&
    titleKind(value.type, value.title) !== null &&
    publishedAt(value.publishedAt)
  );
}
function validFilter(value: unknown): value is SharedAssetFilter {
  return (
    exact(value, [], ['type', 'kind', 'before']) &&
    (!Object.hasOwn(value, 'type') || oneOf(value.type, assetTypes)) &&
    (!Object.hasOwn(value, 'kind') ||
      (typeof value.kind === 'string' && /^[A-Za-z -]{1,40}$/.test(value.kind))) &&
    (!Object.hasOwn(value, 'before') || cursor(value.before))
  );
}
function isPage(value: unknown, filter: SharedAssetFilter): value is SharedAssetPage {
  if (
    !exact(value, ['assets', 'next']) ||
    !Array.isArray(value.assets) ||
    value.assets.length > 24 ||
    !value.assets.every(isSummary) ||
    (value.next !== null &&
      (!cursor(value.next) ||
        value.assets.length !== 24 ||
        (filter.before !== undefined && value.next >= filter.before)))
  )
    return false;
  return (
    new Set(value.assets.map((item) => item.assetId)).size === value.assets.length &&
    value.assets.every(
      (item) =>
        (!filter.type || item.type === filter.type) &&
        (!filter.kind || titleKind(item.type, item.title) === filter.kind),
    )
  );
}
/** Copy only stable public pin fields from a validated catalogue summary. */
export function sharedAssetPin(summary: unknown): SharedAssetPin | null {
  return isSummary(summary)
    ? { assetId: summary.assetId, revision: summary.revision, digest: summary.digest }
    : null;
}
// Identical canonical key sorting to the platform; arrays retain their order.
function canonicalJson(value: unknown): string {
  function canonical(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(canonical);
    if (record(input))
      return Object.fromEntries(
        Object.entries(input)
          .filter(([, item]) => item !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => [key, canonical(item)]),
      );
    return input;
  }
  return JSON.stringify(canonical(value));
}
async function verify(value: unknown, pin: SharedAssetPin): Promise<SharedAsset | null> {
  if (
    !exact(value, ['manifest', 'digest']) ||
    !isManifest(value.manifest) ||
    !digest(value.digest) ||
    value.manifest.assetId !== pin.assetId ||
    value.manifest.revision !== pin.revision ||
    value.digest !== pin.digest
  )
    return null;
  try {
    const bytes = new TextEncoder().encode(canonicalJson(value.manifest));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const actual = `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    if (actual !== pin.digest) return null;
    return { manifest: value.manifest, digest: actual };
  } catch {
    return null;
  }
}
type HttpResult =
  | { kind: 'ok'; value: unknown }
  | { kind: 'transient' | 'missing' | 'refused' | 'invalid' };
function discard(response: Response) {
  // Do not let a stalled cancel turn an explicit refusal into a timeout.
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    /* Already closed. */
  }
}
async function fetchJson(
  fetcher: typeof fetch,
  url: URL,
  cap: number,
  signal: AbortSignal,
): Promise<HttpResult> {
  let response: Response;
  try {
    response = await fetcher(url.href, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal,
    });
  } catch {
    return { kind: 'transient' };
  }
  if (!(response instanceof Response)) return { kind: 'invalid' };
  if (signal.aborted) {
    discard(response);
    return { kind: 'transient' };
  }
  // A standards-compliant redirect:error fetch never returns another URL.
  if (response.redirected || (response.url && response.url !== url.href)) {
    discard(response);
    return { kind: 'invalid' };
  }
  if (response.status !== 200) {
    discard(response);
    if (response.status === 404 || response.status === 410) return { kind: 'missing' };
    if (response.status >= 500 && response.status <= 599) return { kind: 'transient' };
    return { kind: 'refused' };
  }
  const contentType = response.headers.get('content-type');
  const length = response.headers.get('content-length');
  if (
    !contentType ||
    !/^application\/json(?:\s*;|$)/i.test(contentType) ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > cap)) ||
    !response.body
  ) {
    discard(response);
    return { kind: 'invalid' };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (signal.aborted) {
        void reader.cancel().catch(() => undefined);
        return { kind: 'transient' };
      }
      size += value.byteLength;
      if (size > cap) {
        void reader.cancel().catch(() => undefined);
        return { kind: 'invalid' };
      }
      chunks.push(value);
    }
  } catch {
    return { kind: 'transient' };
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return {
      kind: 'ok',
      value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
    };
  } catch {
    return { kind: 'invalid' };
  }
}
async function requestJson(fetcher: typeof fetch, url: URL, cap: number): Promise<HttpResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetchJson(fetcher, url, cap, controller.signal),
      new Promise<HttpResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ kind: 'transient' });
        }, REQUEST_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return { kind: 'invalid' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
type CacheEntry = { json: string; bytes: number; verifiedAt: number };
/**
 * Default off. Fixed public GET endpoint, no browser credentials and no writes.
 * The optional transport is for synthetic tests. A transient failure can reuse
 * a previously verified exact pin in a bounded, per-client in-memory LRU.
 * An explicit refusal, missing pin or integrity failure is never masked by cache.
 */
export function createSharedAssetCatalogueClient(
  options: SharedAssetCatalogueOptions = {},
  fetcher: typeof fetch = fetch,
): SharedAssetCatalogueClient {
  const enabled = options.enabled === true;
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<SharedAssetRead<SharedAsset>>>();
  let cacheBytes = 0;
  let generation = 0;
  let activeLists = 0;
  function invalidateCache() {
    generation++;
    cache.clear();
    cacheBytes = 0;
  }
  const key = (pin: SharedAssetPin) => `${pin.assetId}:${pin.revision}:${pin.digest}`;
  function remove(k: string) {
    const old = cache.get(k);
    if (old) {
      cacheBytes -= old.bytes;
      cache.delete(k);
    }
  }
  function save(pin: SharedAssetPin, asset: SharedAsset) {
    const k = key(pin);
    const json = JSON.stringify(asset);
    const bytes = new TextEncoder().encode(json).byteLength;
    remove(k);
    if (bytes > MAX_CACHE_BYTES) return;
    while (cache.size >= MAX_CACHE_ENTRIES || cacheBytes + bytes > MAX_CACHE_BYTES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest);
    }
    cache.set(k, { json, bytes, verifiedAt: Date.now() });
    cacheBytes += bytes;
  }
  async function cached(
    pin: SharedAssetPin,
    started: number,
  ): Promise<SharedAssetRead<SharedAsset>> {
    const k = key(pin);
    const entry = cache.get(k);
    if (!entry || started !== generation) return { status: 'unavailable' };
    const age = Date.now() - entry.verifiedAt;
    if (age < 0 || age > MAX_CACHE_AGE_MS) {
      remove(k);
      return { status: 'unavailable' };
    }
    const verified = await verify(JSON.parse(entry.json), pin);
    if (started !== generation) return { status: 'unavailable' };
    if (!verified) {
      remove(k);
      return { status: 'invalid' };
    }
    cache.delete(k);
    cache.set(k, entry);
    return { status: 'cached', value: verified };
  }
  async function readPin(
    requested: SharedAssetPin,
    started: number,
  ): Promise<SharedAssetRead<SharedAsset>> {
    const url = new URL(SHARED_ASSET_ENDPOINT);
    url.searchParams.set('id', requested.assetId);
    url.searchParams.set('revision', String(requested.revision));
    const result = await requestJson(fetcher, url, MAX_PIN_RESPONSE_BYTES);
    if (started !== generation) return { status: 'unavailable' };
    if (result.kind === 'transient') return cached(requested, started);
    if (result.kind !== 'ok') {
      // A refusal or missing exact asset could be a server-wide disable or
      // takedown policy. Do not allow different cached pins to mask it.
      invalidateCache();
      return {
        status:
          result.kind === 'missing'
            ? 'not-found'
            : result.kind === 'invalid'
              ? 'invalid'
              : 'unavailable',
      };
    }
    const verified = exact(result.value, ['asset'])
      ? await verify(result.value.asset, requested)
      : null;
    if (started !== generation) return { status: 'unavailable' };
    if (!verified) {
      invalidateCache();
      return { status: 'invalid' };
    }
    save(requested, verified);
    return { status: 'ok', value: verified };
  }
  function copy(result: SharedAssetRead<SharedAsset>): SharedAssetRead<SharedAsset> {
    // Concurrent consumers must not share a mutable geometry object.
    return result.status === 'ok' || result.status === 'cached'
      ? { status: result.status, value: JSON.parse(JSON.stringify(result.value)) }
      : { status: result.status };
  }
  return {
    async list(filter = {}) {
      if (!enabled) return { status: 'disabled' };
      if (!validFilter(filter)) return { status: 'invalid' };
      if (activeLists >= MAX_LISTS_IN_FLIGHT) return { status: 'unavailable' };
      const started = generation;
      activeLists++;
      try {
        const requested = { ...filter };
        const url = new URL(SHARED_ASSET_ENDPOINT);
        url.searchParams.set('schemaVersion', '1');
        if (requested.type) url.searchParams.set('type', requested.type);
        if (requested.kind) url.searchParams.set('kind', requested.kind);
        if (requested.before !== undefined)
          url.searchParams.set('before', String(requested.before));
        const result = await requestJson(fetcher, url, MAX_PAGE_RESPONSE_BYTES);
        if (started !== generation) return { status: 'unavailable' };
        if (result.kind === 'invalid') {
          invalidateCache();
          return { status: 'invalid' };
        }
        if (result.kind !== 'ok') {
          if (result.kind !== 'transient') invalidateCache();
          return { status: 'unavailable' };
        }
        if (!isPage(result.value, requested)) {
          invalidateCache();
          return { status: 'invalid' };
        }
        return { status: 'ok', value: result.value };
      } finally {
        activeLists--;
      }
    },
    async get(pin) {
      if (!enabled) return { status: 'disabled' };
      if (!isPin(pin)) return { status: 'invalid' };
      // Snapshot caller's pin before awaiting network; the game can edit its own
      // placement without changing which immutable revision this read verifies.
      const requested = { assetId: pin.assetId, revision: pin.revision, digest: pin.digest };
      const k = key(requested);
      const previous = inFlight.get(k);
      if (previous) return copy(await previous);
      if (inFlight.size >= MAX_IN_FLIGHT) return { status: 'unavailable' };
      const work = readPin(requested, generation);
      inFlight.set(k, work);
      try {
        return copy(await work);
      } finally {
        if (inFlight.get(k) === work) inFlight.delete(k);
      }
    },
    clearCache: invalidateCache,
  };
}
