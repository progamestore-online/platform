import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveMemeRecipe } from '../../../packages/games-sdk/src/meme-recipe.ts';
import { MemeCommunityPrototype } from '../src/meme-community.ts';

const manifest = {
  topics: {
    pets: {
      patterns: {
        greeting: {
          slots: { animal: { cat: 'cat' } },
          template: 'Hello {animal}!',
        },
      },
      artIds: ['cat'],
      animationIds: ['bounce'],
      characterIds: ['avatar'],
    },
  },
};
const recipe = {
  version: 1,
  topicId: 'pets',
  patternId: 'greeting',
  slots: { animal: 'cat' },
  artId: 'cat',
  animationId: 'bounce',
  characterId: 'avatar',
};
const store = (gate = async () => true) =>
  new MemeCommunityPrototype((value) => resolveMemeRecipe(value, manifest), gate);

test('prototype hides removal capabilities, retries only with the capability, and tombstones removals', async () => {
  const feed = store();
  const created = await feed.publish('meme-garden', recipe);
  assert.match(created.postId, /^[a-f0-9]{64}$/);
  assert.match(created.removalToken, /^[a-f0-9]{64}$/);
  assert.deepEqual(await feed.publish('meme-garden', recipe, created.removalToken), created);
  assert.equal(await feed.publish('meme-garden', recipe), null);
  const list = await feed.list('meme-garden');
  const detail = await feed.detail('meme-garden', created.postId);
  assert.equal(detail.postId, created.postId);
  assert.equal(JSON.stringify([list, detail]).includes(created.removalToken), false);
  assert.equal(feed.remove(created.postId, 'wrong'), false);
  assert.equal(feed.remove(created.postId, created.removalToken), true);
  assert.equal(await feed.detail('meme-garden', created.postId), null);
  assert.equal(await feed.publish('meme-garden', recipe, created.removalToken), null);
});

test('prototype enforces the supplied approval gate on creation and every read', async () => {
  let allowed = true;
  const feed = store(async () => allowed);
  const created = await feed.publish('meme-garden', recipe);
  allowed = false;
  assert.equal(await feed.publish('meme-garden', recipe), null);
  assert.deepEqual(await feed.list('meme-garden'), []);
  assert.equal(await feed.detail('meme-garden', created.postId), null);
});

test('prototype rejects invalid recipes and unregistered game IDs', async () => {
  const feed = store();
  for (const invalid of [
    { ...recipe, topicId: 'unknown' },
    { ...recipe, patternId: 'unknown' },
    { ...recipe, artId: 'unknown' },
    { ...recipe, characterId: 'unknown' },
    { ...recipe, animationId: 'unknown' },
    { ...recipe, text: 'arbitrary' },
  ])
    assert.equal(await feed.publish('meme-garden', invalid), null);
  assert.equal(await feed.publish('other', recipe), null);
  assert.equal(
    resolveMemeRecipe(recipe, {
      topics: {
        pets: {
          ...manifest.topics.pets,
          patterns: {
            greeting: { ...manifest.topics.pets.patterns.greeting, template: '{{animal}}' },
          },
        },
      },
    }),
    null,
  );
});
