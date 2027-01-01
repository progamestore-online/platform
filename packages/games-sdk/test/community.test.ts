import { afterEach, describe, expect, it, vi } from 'vitest';
import { publicCommunityUrl } from '../../../workers/mcp/src/community-route.js';
import {
  communityPostUrl,
  getCreatorPosts,
  getRelatedCommunityPosts,
  SUPPORTED_COMMUNITY_SOURCES,
} from '../src/community.js';

afterEach(() => vi.unstubAllGlobals());

it('matches public author names within the newest source page and limits results', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            posts: [
              { id: 1, game: 'influenca', author: 'Avery' },
              { id: 2, game: 'influenca', author: 'Avery' },
              { id: 3, game: 'canvas-club', author: 'Avery' },
              { id: 4, game: 'influenca', author: 'Other' },
            ],
            next: null,
          }),
        ),
    ),
  );
  expect(await getCreatorPosts('Avery', 'influenca', { limit: 1 })).toEqual([
    { id: 1, game: 'influenca', author: 'Avery' },
  ]);
  await expect(getCreatorPosts('Avery', 'meme-garden' as never)).rejects.toThrow();
  await expect(getCreatorPosts('Avery', 'influenca', { limit: 25 })).rejects.toThrow();
});

it('requests a bounded related page using both source identifiers and child mode', async () => {
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          posts: [
            { id: 1, game: 'influenca' },
            { id: 2, game: 'meme-garden' },
          ],
          next: null,
        }),
      ),
  );
  vi.stubGlobal('fetch', fetch);
  expect(await getRelatedCommunityPosts('influenca:post_1', 2, 'child')).toEqual([
    { id: 1, game: 'influenca' },
  ]);
  const url = new URL(fetch.mock.calls[0][0] as unknown as URL);
  expect(url.searchParams.get('game')).toBe('influenca');
  expect(url.searchParams.get('relatedTo')).toBe('post_1');
  expect(url.searchParams.get('audience')).toBe('child');
  await expect(getRelatedCommunityPosts('post_1')).rejects.toThrow();
  await expect(getRelatedCommunityPosts('meme-garden:post_1')).rejects.toThrow();
  await expect(getRelatedCommunityPosts('influenca:post_1', 25)).rejects.toThrow();
  expect(SUPPORTED_COMMUNITY_SOURCES).toEqual(['canvas-club', 'influenca']);
});

describe('communityPostUrl', () => {
  const id = '9f1319c1-ee3b-4487-81cb-a726dab77f22';
  const canvas = {
    game: 'canvas-club',
    sourceId: id,
    url: `https://canvas-club.progamestore.online/?drawing=${id}`,
  };
  it('accepts exact routes for the two supported sources', () => {
    expect(communityPostUrl(canvas)).toBe(canvas.url);
    expect(publicCommunityUrl('canvas-club', id, `/?drawing=${id}`)).toBe(communityPostUrl(canvas));
    const influenca = {
      game: 'influenca',
      sourceId: id,
      url: `https://influenca.progamestore.online/?post=${id}`,
    };
    expect(communityPostUrl(influenca)).toBe(influenca.url);
  });
  it('rejects ambiguous, mismatched and unsupported routes', () => {
    for (const url of [
      `https://evil.example/?drawing=${id}`,
      `https://canvas-club.progamestore.online/?drawing=${id}&drawing=other`,
      'https://canvas-club.progamestore.online/',
      `https://canvas-club.progamestore.online/?drawing=${id}#other`,
      `https://canvas-club.progamestore.online/other?drawing=${id}`,
      'https://canvas-club.progamestore.online/?drawing=other',
    ])
      expect(communityPostUrl({ ...canvas, url })).toBeNull();
    expect(communityPostUrl({ ...canvas, game: 'meme-garden' })).toBeNull();
    expect(communityPostUrl({ ...canvas, sourceId: 'bad&post=other' })).toBeNull();
  });
});
