import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type {
  SharedAsset,
  SharedAssetContent,
  SharedAssetManifest,
  SharedAssetPin,
} from '../src/assets.js';
import {
  createSharedAssetCatalogueClient,
  SHARED_ASSET_ENDPOINT,
  sharedAssetPin,
} from '../src/assets.js';

const car: SharedAssetContent = {
  schemaVersion: 1,
  type: 'vehicle',
  kind: 'Car',
  provenance: { origin: 'creator-original', permission: 'pgs-reuse-permitted' },
  objects: [{ shape: 'box', at: [0, 0.5, 0], size: [2, 1, 3], color: '#3366aa', finish: 'metal' }],
};
const venue: SharedAssetContent = {
  ...car,
  type: 'venue',
  kind: 'Hotel lobby',
  theme: 'Victorian',
  background: '#ddeeff',
};
const alias = `Creator-${'a'.repeat(24)}`;
const date = '2027-01-01T00:00:00.000Z';
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
function hashed(manifest: unknown): string {
  return (
    'sha256:' +
    createHash('sha256')
      .update(JSON.stringify(canonical(manifest)))
      .digest('hex')
  );
}
function fixture(index = 1, revision = 1, content: SharedAssetContent = car): SharedAsset {
  const manifest: SharedAssetManifest = {
    assetId: `asset-${index.toString(16).padStart(32, '0')}`,
    revision,
    creatorAlias: alias,
    publishedAt: date,
    content,
  };
  return { manifest, digest: hashed(manifest) };
}
function pin(asset: SharedAsset): SharedAssetPin {
  return {
    assetId: asset.manifest.assetId,
    revision: asset.manifest.revision,
    digest: asset.digest,
  };
}
function summary(asset: SharedAsset) {
  const content = asset.manifest.content;
  return {
    ...pin(asset),
    creatorAlias: alias,
    publishedAt: date,
    type: content.type,
    title: content.type === 'venue' ? `${content.theme} ${content.kind}` : content.kind,
  };
}
const reply = (asset: SharedAsset) => Response.json({ asset });
const offline = () => Promise.reject(new TypeError('synthetic offline'));
const transport = (fn: (url: string, init: RequestInit) => Promise<Response> | Response) =>
  vi.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
    fn(String(url), init ?? {}),
  ) as unknown as typeof fetch;

describe('shared asset public SDK', () => {
  it('is off by default; explicit enable only uses the fixed public GET endpoint without credentials', async () => {
    const item = fixture();
    const mock = transport((url, init) => {
      expect(url.startsWith(`${SHARED_ASSET_ENDPOINT}?`)).toBe(true);
      expect(init.method).toBe('GET');
      expect(init.credentials).toBe('omit');
      expect(init.redirect).toBe('error');
      expect(init.referrerPolicy).toBe('no-referrer');
      expect(init.headers).toEqual({ Accept: 'application/json' });
      expect(init.body).toBeUndefined();
      return Response.json({ assets: [summary(item)], next: null });
    });
    const disabled = createSharedAssetCatalogueClient({}, mock);
    expect(await disabled.list()).toEqual({ status: 'disabled' });
    expect(await disabled.get(pin(item))).toEqual({ status: 'disabled' });
    expect(mock).not.toHaveBeenCalled();
    const enabled = createSharedAssetCatalogueClient({ enabled: true }, mock);
    const result = await enabled.list({ type: 'vehicle', kind: 'Car' });
    expect(result).toEqual({ status: 'ok', value: { assets: [summary(item)], next: null } });
    expect(mock).toHaveBeenCalledWith(
      `${SHARED_ASSET_ENDPOINT}?schemaVersion=1&type=vehicle&kind=Car`,
      expect.anything(),
    );
    expect(sharedAssetPin(summary(item))).toEqual(pin(item));
    expect(sharedAssetPin({ ...summary(item), ownerId: 'private' })).toBeNull();
  });

  it('verifies exact manifest digest and retains prior revision even if retired from discovery', async () => {
    const old = fixture(1, 1, venue);
    const latest = fixture(1, 2, { ...venue, background: '#123456' });
    const mock = transport((url) => {
      const u = new URL(url);
      if (!u.searchParams.has('id')) return Response.json({ assets: [], next: null });
      expect(u.searchParams.get('id')).toBe(old.manifest.assetId);
      return reply(u.searchParams.get('revision') === '1' ? old : latest);
    });
    const sdk = createSharedAssetCatalogueClient({ enabled: true }, mock);
    expect(await sdk.list()).toEqual({ status: 'ok', value: { assets: [], next: null } });
    expect(await sdk.get(pin(old))).toEqual({ status: 'ok', value: old });
    expect(await sdk.get(pin(latest))).toEqual({ status: 'ok', value: latest });
    expect(await sdk.get(pin(old))).toEqual({ status: 'ok', value: old });
    expect(mock).toHaveBeenCalledWith(
      `${SHARED_ASSET_ENDPOINT}?id=${old.manifest.assetId}&revision=1`,
      expect.anything(),
    );
  });

  it('rejects wrong identity, digest, ordered geometry, privacy fields and unsafe or excessive geometry', async () => {
    const item = fixture();
    const tampered = { ...item.manifest, content: { ...car, kind: 'Van' } };
    const mismatches = [
      { ...item, manifest: tampered },
      { manifest: tampered, digest: hashed(tampered) },
      fixture(2),
      fixture(1, 2),
      { ...item, digest: `sha256:${'0'.repeat(64)}` },
      { ...item, ownerId: 'private' },
    ];
    for (const bad of mismatches) {
      const sdk = createSharedAssetCatalogueClient(
        { enabled: true },
        transport(() => Response.json({ asset: bad })),
      );
      expect(await sdk.get(pin(item))).toEqual({ status: 'invalid' });
    }
    const object = car.objects[0]!;
    const invalid = [
      { ...item.manifest, ownerId: 'private' },
      { ...item.manifest, creatorAlias: 'real-private-name' },
      { ...item.manifest, publishedAt: '2027-02-31T00:00:00.000Z' },
      { ...item.manifest, content: { ...car, uri: 'https://example.invalid/model.glb' } },
      { ...item.manifest, content: { ...car, schemaVersion: 2 } },
      {
        ...item.manifest,
        content: { ...car, provenance: { origin: 'third-party', permission: 'unknown' } },
      },
      { ...item.manifest, content: { ...car, objects: [{ ...object, script: 'unsafe' }] } },
      { ...item.manifest, content: { ...car, objects: [{ ...object, size: [0, 1, 1] }] } },
      {
        ...item.manifest,
        content: {
          ...car,
          objects: [
            {
              ...object,
              shape: 'mesh',
              vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0],
              triangles: [0, 1, 3],
            },
          ],
        },
      },
      { ...item.manifest, content: { ...car, objects: Array(241).fill(object) } },
      {
        ...item.manifest,
        content: {
          ...car,
          objects: Array(3).fill({
            ...object,
            shape: 'mesh',
            vertices: Array(12000).fill(0),
            triangles: [0, 1, 2],
          }),
        },
      },
    ];
    for (const badManifest of invalid) {
      const bad = { manifest: badManifest, digest: hashed(badManifest) };
      const sdk = createSharedAssetCatalogueClient(
        { enabled: true },
        transport(() => Response.json({ asset: bad })),
      );
      expect(
        await sdk.get({ assetId: item.manifest.assetId, revision: 1, digest: bad.digest }),
      ).toEqual({ status: 'invalid' });
    }
    const mock = transport(() => reply(item));
    const sdk = createSharedAssetCatalogueClient({ enabled: true }, mock);
    for (const badPin of [
      { ...pin(item), ownerId: 'private' },
      { ...pin(item), revision: 0 },
      { ...pin(item), assetId: 'https://example.invalid' },
      { ...pin(item), digest: 'abc' },
    ])
      expect(await sdk.get(badPin as SharedAssetPin)).toEqual({ status: 'invalid' });
    expect(mock).not.toHaveBeenCalled();
  });

  it('uses only the same verified exact cached pin on transient failure and does not mask refusal or tampering', async () => {
    const item = fixture();
    let response: () => Promise<Response> | Response = () => reply(item);
    const sdk = createSharedAssetCatalogueClient(
      { enabled: true },
      transport(() => response()),
    );
    const first = await sdk.get(pin(item));
    expect(first.status).toBe('ok');
    if (first.status === 'ok') first.value.manifest.content.objects[0]!.color = '#000000';
    response = offline;
    expect(await sdk.get(pin(item))).toEqual({ status: 'cached', value: item });
    expect(await sdk.get(pin(fixture(1, 2)))).toEqual({ status: 'unavailable' });
    response = () => new Response('', { status: 503 });
    expect(await sdk.get(pin(item))).toEqual({ status: 'cached', value: item });
    response = () => new Response('', { status: 404 });
    expect(await sdk.get(pin(item))).toEqual({ status: 'not-found' });
    response = offline;
    expect(await sdk.get(pin(item))).toEqual({ status: 'unavailable' });
    response = () => reply(item);
    await sdk.get(pin(item));
    response = () => new Response('', { status: 403 });
    expect(await sdk.get(pin(item))).toEqual({ status: 'unavailable' });
    response = offline;
    expect(await sdk.get(pin(item))).toEqual({ status: 'unavailable' });
    response = () => reply(item);
    await sdk.get(pin(item));
    response = () => Response.json({ asset: { ...item, digest: `sha256:${'0'.repeat(64)}` } });
    expect(await sdk.get(pin(item))).toEqual({ status: 'invalid' });
    response = offline;
    expect(await sdk.get(pin(item))).toEqual({ status: 'unavailable' });
  });

  it('clears all pins and outstanding fallback authority on explicit missing/refused or invalid catalogue policy', async () => {
    const a = fixture(1);
    const b = fixture(2);
    let mode: 'online' | 'missing' | 'refused' | 'offline' | 'invalid' = 'online';
    const sdk = createSharedAssetCatalogueClient(
      { enabled: true },
      transport((url) => {
        if (mode === 'offline') return offline();
        if (mode === 'missing') return new Response('', { status: 404 });
        if (mode === 'refused') return new Response('', { status: 403 });
        if (mode === 'invalid') return Response.json({ privateOwner: 'never' });
        const id = new URL(url).searchParams.get('id');
        return reply(id === a.manifest.assetId ? a : b);
      }),
    );
    for (const refusal of ['missing', 'refused', 'invalid'] as const) {
      mode = 'online';
      expect((await sdk.get(pin(a))).status).toBe('ok');
      expect((await sdk.get(pin(b))).status).toBe('ok');
      mode = refusal;
      expect((await sdk.get(pin(a))).status).not.toBe('cached');
      mode = 'offline';
      expect((await sdk.get(pin(b))).status).toBe('unavailable');
    }
    mode = 'online';
    await sdk.get(pin(b));
    mode = 'missing';
    expect((await sdk.list()).status).toBe('unavailable');
    mode = 'offline';
    expect((await sdk.get(pin(b))).status).toBe('unavailable');
  });

  it('bounds the per-client LRU entry count and byte use and expires old verified cache', async () => {
    let online = true;
    const many = Array.from({ length: 13 }, (_, index) => fixture(index + 1));
    const sdk = createSharedAssetCatalogueClient(
      { enabled: true },
      transport((url) => {
        const found = many.find(
          (item) => new URL(url).searchParams.get('id') === item.manifest.assetId,
        )!;
        return online ? reply(found) : offline();
      }),
    );
    for (const item of many) expect((await sdk.get(pin(item))).status).toBe('ok');
    online = false;
    expect((await sdk.get(pin(many[0]!))).status).toBe('unavailable');
    expect((await sdk.get(pin(many[12]!))).status).toBe('cached');

    const mesh: SharedAssetContent = {
      ...car,
      objects: [
        {
          ...car.objects[0]!,
          shape: 'mesh',
          vertices: Array(12000).fill(0.12345678901234566),
          triangles: Array(12000).fill(3999),
        },
      ],
    };
    const large = Array.from({ length: 9 }, (_, index) => fixture(index + 40, 1, mesh));
    online = true;
    const weighted = createSharedAssetCatalogueClient(
      { enabled: true },
      transport((url) => {
        const found = large.find(
          (item) => new URL(url).searchParams.get('id') === item.manifest.assetId,
        )!;
        return online ? reply(found) : offline();
      }),
    );
    for (const item of large) expect((await weighted.get(pin(item))).status).toBe('ok');
    online = false;
    expect((await weighted.get(pin(large[0]!))).status).toBe('unavailable');
    expect((await weighted.get(pin(large[8]!))).status).toBe('cached');

    const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      online = true;
      await sdk.get(pin(many[0]!));
      online = false;
      now.mockReturnValue(1_800_000_000_000 + 24 * 60 * 60 * 1000 + 1);
      expect((await sdk.get(pin(many[0]!))).status).toBe('unavailable');
    } finally {
      now.mockRestore();
    }
  });

  it('shares one in-flight exact read without sharing mutable returned geometry; clear cannot repopulate stale cache', async () => {
    const item = fixture();
    let resolve!: (r: Response) => void;
    const mock = transport(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        }),
    );
    const sdk = createSharedAssetCatalogueClient({ enabled: true }, mock);
    const mutable = pin(item);
    const p = sdk.get(mutable);
    const q = sdk.get(pin(item));
    mutable.revision = 2;
    expect(mock).toHaveBeenCalledTimes(1);
    resolve(reply(item));
    const [one, two] = await Promise.all([p, q]);
    expect(one).toEqual({ status: 'ok', value: item });
    expect(two).toEqual({ status: 'ok', value: item });
    if (one.status === 'ok') one.value.manifest.content.objects[0]!.color = '#000000';
    expect(two).toEqual({ status: 'ok', value: item });
    const late = sdk.get(pin(item));
    sdk.clearCache();
    resolve(reply(item));
    expect(await late).toEqual({ status: 'unavailable' });
  });

  it('bounds simultaneous unique pin and list requests and snapshots filters before awaiting', async () => {
    const items = Array.from({ length: 9 }, (_, index) => fixture(index + 1));
    const pending: Array<{ url: string; resolve: (r: Response) => void }> = [];
    const sdk = createSharedAssetCatalogueClient(
      { enabled: true },
      transport((url) => new Promise<Response>((resolve) => pending.push({ url, resolve }))),
    );
    const reads = items.slice(0, 8).map((item) => sdk.get(pin(item)));
    expect(pending).toHaveLength(8);
    expect(await sdk.get(pin(items[8]!))).toEqual({ status: 'unavailable' });
    for (const pendingRead of pending) {
      const item = items.find(
        (value) => new URL(pendingRead.url).searchParams.get('id') === value.manifest.assetId,
      )!;
      pendingRead.resolve(reply(item));
    }
    expect((await Promise.all(reads)).map((v) => v.status)).toEqual(Array(8).fill('ok'));
    pending.length = 0;
    const filter: { type: 'vehicle' | 'venue' } = { type: 'vehicle' };
    const list1 = sdk.list(filter);
    filter.type = 'venue';
    const list2 = sdk.list({ type: 'vehicle' });
    expect(await sdk.list()).toEqual({ status: 'unavailable' });
    expect(pending).toHaveLength(2);
    for (const request of pending) {
      expect(new URL(request.url).searchParams.get('type')).toBe('vehicle');
      request.resolve(Response.json({ assets: [summary(items[0]!)], next: null }));
    }
    expect((await list1).status).toBe('ok');
    expect((await list2).status).toBe('ok');
  });

  it('fails closed when WebCrypto is not available', async () => {
    const item = fixture();
    const sdk = createSharedAssetCatalogueClient(
      { enabled: true },
      transport(() => reply(item)),
    );
    vi.stubGlobal('crypto', undefined);
    try {
      expect(await sdk.get(pin(item))).toEqual({ status: 'invalid' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects untrusted list summary/filter/cursor fields, duplicates and oversized responses', async () => {
    const item = fixture();
    const row = summary(item);
    for (const page of [
      { assets: [{ ...row, ownerId: 'private' }], next: null },
      { assets: [{ ...row, title: 'arbitrary text' }], next: null },
      { assets: [row, row], next: null },
      { assets: Array(25).fill(row), next: null },
      { assets: [row], next: 1 },
      { assets: [row], next: null, ownerId: 'private' },
    ]) {
      const sdk = createSharedAssetCatalogueClient(
        { enabled: true },
        transport(() => Response.json(page)),
      );
      expect(await sdk.list()).toEqual({ status: 'invalid' });
    }
    const mock = transport(() => Response.json({ assets: [row], next: null }));
    const sdk = createSharedAssetCatalogueClient({ enabled: true }, mock);
    for (const filter of [
      { type: 'unknown' },
      { before: 0 },
      { ownerId: 'private' },
      { kind: '<script>' },
    ])
      expect(await sdk.list(filter as never)).toEqual({ status: 'invalid' });
    expect(mock).not.toHaveBeenCalled();
    expect(await sdk.list({ type: 'venue' })).toEqual({ status: 'invalid' });
    const large = createSharedAssetCatalogueClient(
      { enabled: true },
      transport(
        () => new Response('x'.repeat(70000), { headers: { 'Content-Type': 'application/json' } }),
      ),
    );
    expect(await large.list()).toEqual({ status: 'invalid' });
  });

  it('refuses redirected, malformed, non-JSON and streaming oversize pin payloads', async () => {
    const item = fixture();
    const foreign = reply(item);
    Object.defineProperty(foreign, 'url', { value: 'https://example.invalid/v1/assets' });
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(600000));
      },
      cancel() {
        canceled = true;
      },
    });
    for (const response of [
      foreign,
      new Response('not JSON', { headers: { 'Content-Type': 'application/json' } }),
      new Response(JSON.stringify({ asset: item }), { headers: { 'Content-Type': 'text/html' } }),
      new Response(stream, { headers: { 'Content-Type': 'application/json' } }),
      new Response('', {
        headers: { 'Content-Type': 'application/json', 'Content-Length': '999999' },
      }),
    ]) {
      const sdk = createSharedAssetCatalogueClient(
        { enabled: true },
        transport(() => response),
      );
      expect(await sdk.get(pin(item))).toEqual({ status: 'invalid' });
    }
    expect(canceled).toBe(true);
  });
});
