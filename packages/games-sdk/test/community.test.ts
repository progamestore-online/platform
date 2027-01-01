import { describe, expect, it } from 'vitest';
import { communityPostUrl } from '../src/community.js';

describe('communityPostUrl', () => {
  const id = '9f1319c1-ee3b-4487-81cb-a726dab77f22';
  const canvas = {
    game: 'canvas-club',
    sourceId: id,
    url: `https://canvas-club.progamestore.online/?drawing=${id}`,
  };
  it('accepts exact routes for the two supported sources', () => {
    expect(communityPostUrl(canvas)).toBe(canvas.url);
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
