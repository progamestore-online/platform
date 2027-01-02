import { describe, expect, it } from 'vitest';
import {
  communityCardLinks,
  createCommunityRegistry,
  listUniversalCommunity,
  type UniversalCommunityPost,
} from '../src/universal-community.js';

const adapter = (game: string) => ({
  game,
  audiences: ['general' as const],
  kinds: ['art'],
  actions: ['like' as const],
  postRoute: (id: string, url: string) => url === `https://${game}.example/post/${id}`,
  characterRoute: (id: string, url: string) => url === `https://${game}.example/character/${id}`,
});
const registry = createCommunityRegistry([adapter('one'), adapter('two')]);
const post = (game: string, sourceId: string, second: number): UniversalCommunityPost => ({
  game,
  sourceId,
  kind: 'art',
  topic: 'draw',
  publishedAt: `2027-01-01T00:00:${String(second).padStart(2, '0')}.000Z`,
  route: `https://${game}.example/post/${sourceId}`,
});
const yes = () => true;

describe('universal Community contract', () => {
  it('returns only approved public fields and omits an invalid character', () => {
    const input = {
      ...post('one', 'a', 3),
      privateId: 'private',
      character: { id: 'c1', label: 'Label', route: 'https://evil.example/c1', owner: 'private' },
    };
    expect(listUniversalCommunity([input], registry, yes, { audience: 'general' }).posts).toEqual([
      post('one', 'a', 3),
    ]);
    const valid = {
      ...input,
      character: { ...input.character, route: 'https://one.example/character/c1' },
    };
    expect(
      listUniversalCommunity([valid], registry, yes, { audience: 'general' }).posts[0]?.character,
    ).toEqual({ id: 'c1', label: 'Label', route: 'https://one.example/character/c1' });
    expect(
      listUniversalCommunity([valid], registry, () => false, { audience: 'general' }).posts,
    ).toEqual([]);
  });
  it('deduplicates exact snapshots and rejects conflicting snapshots independent of order', () => {
    const a = post('one', 'a', 3);
    const conflict = { ...a, topic: 'other' };
    const filter = { audience: 'general' as const };
    expect(listUniversalCommunity([a, { ...a }], registry, yes, filter).posts).toEqual([a]);
    expect(listUniversalCommunity([a, conflict], registry, yes, filter).posts).toEqual([]);
    expect(listUniversalCommunity([conflict, a], registry, yes, filter).posts).toEqual([]);
  });
  it('uses exact registered post and character routes and source-owned actions', () => {
    const p = {
      ...post('one', 'p', 1),
      character: { id: 'c1', label: 'Same', route: 'https://one.example/character/c1' },
    };
    expect(communityCardLinks(p, adapter('one'))).toEqual({
      post: p.route,
      character: p.character.route,
      actions: [{ action: 'like', url: p.route }],
    });
    expect(
      communityCardLinks({ ...p, route: 'https://evil.example/post/p' }, adapter('one')),
    ).toBeNull();
    expect(
      communityCardLinks(
        { ...p, character: { ...p.character, route: 'https://one.example/character/c2' } },
        adapter('one'),
      )?.character,
    ).toBeNull();
    expect(() => createCommunityRegistry([adapter('one'), adapter('one')])).toThrow();
  });
  it('paginates distinct source IDs without collisions and binds cursor to filter', () => {
    const all = [post('one', 'same', 3), post('two', 'same', 3), post('one', 'old', 1)];
    const filter = { audience: 'general' as const };
    const first = listUniversalCommunity(all, registry, yes, filter, { limit: 1 });
    const second = listUniversalCommunity([post('one', 'new', 4), ...all], registry, yes, filter, {
      limit: 1,
      cursor: first.next!,
    });
    const third = listUniversalCommunity(all, registry, yes, filter, {
      limit: 1,
      cursor: second.next!,
    });
    expect(
      [...first.posts, ...second.posts, ...third.posts].map((p) => `${p.game}:${p.sourceId}`),
    ).toEqual(['two:same', 'one:same', 'one:old']);
    expect(() =>
      listUniversalCommunity(
        all,
        registry,
        yes,
        { ...filter, kind: 'other' },
        { cursor: first.next! },
      ),
    ).toThrow();
  });
  it('fails closed on audience, source, approval, revoked records and exact character filtering', () => {
    const a = {
      ...post('one', 'a', 3),
      character: { id: 'c1', label: 'Same', route: 'https://one.example/character/c1' },
    };
    const b = {
      ...post('one', 'b', 2),
      character: { id: 'c2', label: 'Same', route: 'https://one.example/character/c2' },
    };
    const all = [a, b, post('unknown', 'x', 1), a];
    expect(listUniversalCommunity(all, registry, yes, { audience: 'child' }).posts).toEqual([]);
    expect(
      listUniversalCommunity(all, registry, (p) => p.sourceId !== 'a', { audience: 'general' })
        .posts,
    ).toEqual([b]);
    expect(
      listUniversalCommunity(
        all,
        registry,
        () => {
          throw Error();
        },
        { audience: 'general' },
      ).posts,
    ).toEqual([]);
    expect(
      listUniversalCommunity(all, registry, yes, {
        audience: 'general',
        character: { game: 'one', id: 'c1' },
      }).posts,
    ).toEqual([a]);
    expect(
      listUniversalCommunity(all, registry, yes, { audience: 'general', kind: 'other' }).posts,
    ).toEqual([]);
  });
});
