import { afterEach, describe, expect, it, vi } from 'vitest';
import { listMusicClips, musicClipUrl } from '../src/music.js';

afterEach(() => vi.unstubAllGlobals());

describe('PGS Music Library SDK', () => {
  it('builds stable clip urls and rejects invalid ids', () => {
    expect(musicClipUrl('kpop-sparkle-beat')).toBe(
      'https://mcp.progamestore.online/v1/music/clips/kpop-sparkle-beat.opus',
    );
    for (const bad of ['', '../etc', 'UPPER', '-lead', 'a'.repeat(60)])
      expect(() => musicClipUrl(bad)).toThrow();
  });

  it('lists clips with mood filter and licence metadata', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            version: 1,
            library: 'pgs-music-library',
            clips: [
              {
                id: 'kpop-sparkle-beat',
                title: 'Sparkle Beat',
                moods: ['k-pop'],
                licence: 'Original work for ProGameStore — free for all PGS games',
                credit: 'Original loop composed for the PGS Music Library',
              },
            ],
          }),
        ),
    );
    vi.stubGlobal('fetch', fetch);
    const clips = await listMusicClips({ mood: 'k-pop' });
    expect(clips).toHaveLength(1);
    expect(clips[0]?.credit).toContain('PGS Music Library');
    const url = new URL(fetch.mock.calls[0]?.[0] as unknown as URL);
    expect(url.pathname).toBe('/v1/music/clips');
    expect(url.searchParams.get('mood')).toBe('k-pop');
  });

  it('throws when the library is unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('no', { status: 503 })),
    );
    await expect(listMusicClips()).rejects.toThrow('Music library unavailable');
  });
});
