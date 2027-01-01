import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicCommunityUrl } from '../src/community-route.ts';

test('only exact supported source routes are exposed', () => {
  const id = '9f1319c1-ee3b-4487-81cb-a726dab77f22';
  assert.equal(
    publicCommunityUrl('canvas-club', id, `/?drawing=${id}`),
    `https://canvas-club.progamestore.online/?drawing=${id}`,
  );
  assert.equal(
    publicCommunityUrl('influenca', id, `/?post=${id}`),
    `https://influenca.progamestore.online/?post=${id}`,
  );
  for (const path of [
    '/',
    `/?drawing=${id}&next=https://evil.example`,
    `//evil.example/?drawing=${id}`,
    `/?drawing=${id}#other`,
    '/?drawing=other',
  ])
    assert.equal(publicCommunityUrl('canvas-club', id, path), undefined);
  assert.equal(publicCommunityUrl('meme-garden', id, `/?post=${id}`), undefined);
});
