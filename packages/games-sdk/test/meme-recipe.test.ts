import { describe, expect, it } from 'vitest';
import { type MemeManifest, resolveMemeRecipe } from '../src/meme-recipe';

const manifest: MemeManifest = {
  topics: {
    pets: {
      patterns: {
        greeting: {
          slots: { animal: { cat: 'cat', dog: 'dog', bird: 'bird' } },
          template: 'Hello {animal}!',
        },
        welcome: { slots: { animal: { cat: 'cat' } }, template: 'Welcome {animal}!' },
        hello: { slots: { animal: { cat: 'cat' } }, template: 'Hi {animal}!' },
      },
      artIds: ['cat', 'dog', 'bird'],
      animationIds: ['bounce', 'zoom', 'wave'],
      characterIds: ['avatar', 'robot', 'star'],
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

describe('synthetic meme recipe validation', () => {
  it('resolves canonical caption and copies the recipe', () => {
    const result = resolveMemeRecipe(recipe, manifest);
    expect(result?.caption).toBe('Hello cat!');
    expect(result?.recipe).toEqual(recipe);
    expect(result?.recipe.slots).not.toBe(recipe.slots);
  });
  it('rejects unknown identifiers and unrecognized fields', () => {
    for (const invalid of [
      { ...recipe, topicId: 'missing' },
      { ...recipe, patternId: 'missing' },
      { ...recipe, slots: { animal: 'missing' } },
      { ...recipe, slots: { animal: 'cat', extra: 'cat' } },
      { ...recipe, artId: 'missing' },
      { ...recipe, animationId: 'missing' },
      { ...recipe, characterId: 'missing' },
      { ...recipe, author: 'someone' },
      { ...recipe, text: 'free text' },
      { ...recipe, version: 2 },
      { ...recipe, topicId: '__proto__' },
      { ...recipe, patternId: 'constructor' },
      { ...recipe, artId: 'x'.repeat(65) },
    ])
      expect(resolveMemeRecipe(invalid, manifest)).toBeNull();
  });
  it('rejects captions with unresolved placeholders or an oversized result', () => {
    const pattern = manifest.topics.pets!.patterns.greeting!;
    expect(
      resolveMemeRecipe(recipe, {
        topics: {
          pets: {
            ...manifest.topics.pets!,
            patterns: {
              greeting: { ...pattern, template: 'Hello {missing}' },
            },
          },
        },
      }),
    ).toBeNull();
    expect(
      resolveMemeRecipe(recipe, {
        topics: {
          pets: {
            ...manifest.topics.pets!,
            patterns: {
              greeting: { ...pattern, template: 'x'.repeat(501) },
            },
          },
        },
      }),
    ).toBeNull();
  });
});
