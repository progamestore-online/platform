import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function resolve(s,c,n){
  return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c);
}`)}`,
);
const { musicClips } = await import('../src/music-catalogue.ts');
const { decodeMusicClip, handleMusic, listMusicClips } = await import('../src/music.ts');

const base = 'https://mcp.progamestore.online';

test('catalogue matches canonical data file and every clip has licence metadata', async () => {
  const canonical = JSON.parse(
    await readFile(new URL('../../../data/music/catalogue.v1.json', import.meta.url), 'utf8'),
  );
  assert.equal(canonical.version, 1);
  assert.deepEqual(
    musicClips.map((clip) => clip.id),
    canonical.clips.map((clip) => clip.id),
  );
  assert.equal(new Set(musicClips.map((clip) => clip.id)).size, musicClips.length);
  for (const clip of musicClips) {
    assert.ok(clip.licence && clip.credit && clip.source, clip.id);
    assert.ok(clip.moods.length > 0, clip.id);
    assert.equal(clip.url, `${base}/v1/music/clips/${clip.id}.opus`);
  }
});

test('embedded clip bytes match catalogue size and sha256', () => {
  for (const clip of musicClips) {
    const bytes = decodeMusicClip(clip.id);
    assert.ok(bytes, clip.id);
    assert.equal(bytes.length, clip.bytes, clip.id);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), clip.sha256, clip.id);
    // Ogg container magic for Opus.
    assert.equal(String.fromCharCode(...bytes.slice(0, 4)), 'OggS', clip.id);
  }
  assert.equal(decodeMusicClip('nope'), null);
});

test('list route returns catalogue and filters by mood', async () => {
  const all = handleMusic(new Request(`${base}/v1/music/clips`));
  assert.equal(all.status, 200);
  assert.equal(all.headers.get('access-control-allow-origin'), '*');
  const body = await all.json();
  assert.equal(body.version, 1);
  assert.equal(body.library, 'pgs-music-library');
  assert.equal(body.clips.length, musicClips.length);
  assert.equal(body.clips[0].synthRecipe, undefined);

  const kpop = await handleMusic(new Request(`${base}/v1/music/clips?mood=k-pop`)).json();
  assert.deepEqual(
    kpop.clips.map((clip) => clip.id),
    [
      'kpop-sparkle-beat',
      'kpop-soda-pop-heart',
      'kpop-neon-crown',
      'kpop-moonlight-drive',
      'kpop-mirrorball-funk',
      'kpop-paper-stars',
      'kpop-diamond-mode',
      'kpop-venom-heels',
      'kpop-blackout-drill',
      'kpop-bassline-riot',
      'kpop-midnight-overdrive',
      'kpop-chrome-rebellion',
      'kpop-seoul-city-lights',
      'kpop-retro-heartbeat',
      'kpop-peach-picnic',
      'kpop-velvet-slow-jam',
      'kpop-festival-skyline',
      'kpop-window-seat-daydream',
      'kpop-trot-pop-parade',
      'kpop-midnight-city-drive',
      'kpop-cheer-squad',
      'kpop-moon-waltz',
      'kpop-phonk-pop-drift',
      'kpop-afrobeat-sunshine',
    ],
  );
  assert.equal(listMusicClips('CHILL')[0].id, 'chill-garden-rain');
  assert.equal(listMusicClips('aggressive').length, 5);
  assert.equal(musicClips.length, 31);
  assert.deepEqual(
    listMusicClips('city-pop').map((clip) => clip.id),
    ['kpop-seoul-city-lights', 'kpop-midnight-city-drive'],
  );
  assert.deepEqual(
    listMusicClips('festival').map((clip) => clip.id),
    ['kpop-festival-skyline'],
  );
  assert.equal(listMusicClips('lofi').length, 2);
  assert.deepEqual(
    listMusicClips('trot').map((clip) => clip.id),
    ['kpop-trot-pop-parade'],
  );
  assert.deepEqual(
    listMusicClips('cheer').map((clip) => clip.id),
    ['kpop-cheer-squad'],
  );
  assert.deepEqual(
    listMusicClips('waltz').map((clip) => clip.id),
    ['kpop-moon-waltz'],
  );
  assert.deepEqual(
    listMusicClips('phonk').map((clip) => clip.id),
    ['kpop-phonk-pop-drift'],
  );
  assert.deepEqual(
    listMusicClips('afrobeat').map((clip) => clip.id),
    ['kpop-afrobeat-sunshine'],
  );
  assert.equal(listMusicClips('night').length, 3);
  assert.equal(handleMusic(new Request(`${base}/v1/music/clips?mood=Bad_Mood`)).status, 400);
  assert.equal(handleMusic(new Request(`${base}/v1/music/clips?x=1`)).status, 400);
});

test('clip route serves opus bytes with immutable cache; unknown ids 404', async () => {
  const clip = musicClips[0];
  const response = handleMusic(new Request(`${base}/v1/music/clips/${clip.id}.opus`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/opus');
  assert.match(response.headers.get('cache-control'), /immutable/);
  assert.equal(response.headers.get('etag'), `"${clip.sha256}"`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(bytes.length, clip.bytes);

  const head = handleMusic(
    new Request(`${base}/v1/music/clips/${clip.id}.opus`, { method: 'HEAD' }),
  );
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  assert.equal(handleMusic(new Request(`${base}/v1/music/clips/nope.opus`)).status, 404);
  assert.equal(handleMusic(new Request(`${base}/v1/music/clips/${clip.id}.mp3`)).status, 404);
  assert.equal(handleMusic(new Request(`${base}/v1/music/clips`, { method: 'POST' })).status, 405);
});
