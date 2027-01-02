import { type MusicClip, musicCatalogueVersion, musicClips } from './music-catalogue.js';
import { musicClipData } from './music-clips.js';
import { musicClipDataV4 } from './music-clips-v4.js';
import { musicClipDataV5 } from './music-clips-v5.js';

/**
 * PGS Music Library: one licensed catalogue for every game.
 * Games store only { version: 1, clipId }; clip bytes are served here so no
 * game bundles audio. Catalogue data: data/music/catalogue.v1.json.
 */
export const musicClipsPath = '/v1/music/clips';

const clipPath = /^\/v1\/music\/clips\/([a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?)\.opus$/;
const moodPattern = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

const publicHeaders = {
  'Access-Control-Allow-Origin': '*',
  'X-Content-Type-Options': 'nosniff',
};

function json(value: unknown, status = 200, cacheControl = 'public, max-age=3600') {
  return Response.json(value, {
    status,
    headers: { ...publicHeaders, 'Cache-Control': cacheControl },
  });
}

export function listMusicClips(mood?: string): MusicClip[] {
  if (!mood) return musicClips;
  const wanted = mood.toLowerCase();
  return musicClips.filter((clip) => clip.moods.includes(wanted));
}

export function decodeMusicClip(id: string): Uint8Array | null {
  const encoded = musicClipData[id] ?? musicClipDataV4[id] ?? musicClipDataV5[id];
  if (!encoded) return null;
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Public read-only routes: GET catalogue (optional ?mood=) and GET clip bytes. */
export function handleMusic(request: Request): Response {
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return json({ error: 'Method not allowed' }, 405, 'no-store');

  if (url.pathname === musicClipsPath) {
    const keys = [...url.searchParams.keys()];
    if (keys.some((key) => key !== 'mood') || keys.length > 1)
      return json({ error: 'Invalid music filter' }, 400, 'no-store');
    const mood = url.searchParams.get('mood') ?? undefined;
    if (mood !== undefined && !moodPattern.test(mood))
      return json({ error: 'Invalid music filter' }, 400, 'no-store');
    return json({
      version: musicCatalogueVersion,
      library: 'pgs-music-library',
      clips: listMusicClips(mood),
    });
  }

  const match = clipPath.exec(url.pathname);
  if (match) {
    const clip = musicClips.find((entry) => entry.id === match[1]);
    const bytes = clip ? decodeMusicClip(clip.id) : null;
    if (!clip || !bytes) return json({ error: 'Clip unavailable' }, 404, 'no-store');
    return new Response(request.method === 'HEAD' ? null : bytes, {
      status: 200,
      headers: {
        ...publicHeaders,
        'Content-Type': 'audio/opus',
        'Content-Length': String(bytes.length),
        // Clip IDs are immutable; bytes for an ID never change.
        'Cache-Control': 'public, max-age=31536000, immutable',
        ETag: `"${clip.sha256}"`,
      },
    });
  }

  return json({ error: 'Not found' }, 404, 'no-store');
}
