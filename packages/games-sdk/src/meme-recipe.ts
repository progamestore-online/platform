/** A bounded recipe contains identifiers only; captions come from a reviewed manifest. */
export interface MemeRecipe {
  version: 1;
  topicId: string;
  patternId: string;
  slots: Record<string, string>;
  artId: string;
  animationId: string;
  characterId: string;
}

export interface MemeManifest {
  topics: Record<
    string,
    {
      patterns: Record<
        string,
        {
          slots: Record<string, Record<string, string>>;
          template: string;
        }
      >;
      artIds: readonly string[];
      animationIds: readonly string[];
      characterIds: readonly string[];
    }
  >;
}

export interface ResolvedMemeRecipe {
  recipe: MemeRecipe;
  caption: string;
}

const identifier = /^[a-z0-9][a-z0-9-]{0,63}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Validate against a trusted reviewed manifest, never against client-provided choices. */
export function resolveMemeRecipe(
  value: unknown,
  manifest: MemeManifest,
): ResolvedMemeRecipe | null {
  if (
    !record(value) ||
    Object.keys(value).sort().join(',') !==
      'animationId,artId,characterId,patternId,slots,topicId,version' ||
    value.version !== 1
  )
    return null;
  const { topicId, patternId, artId, animationId, characterId, slots } = value;
  if (
    ![topicId, patternId, artId, animationId, characterId].every(
      (id) => typeof id === 'string' && identifier.test(id),
    ) ||
    !record(slots)
  )
    return null;
  const topic = Object.hasOwn(manifest.topics, topicId as string)
    ? manifest.topics[topicId as string]
    : undefined;
  const pattern =
    topic && Object.hasOwn(topic.patterns, patternId as string)
      ? topic.patterns[patternId as string]
      : undefined;
  if (
    !topic ||
    !pattern ||
    !topic.artIds.includes(artId as string) ||
    !topic.animationIds.includes(animationId as string) ||
    !topic.characterIds.includes(characterId as string)
  )
    return null;
  const names = Object.keys(pattern.slots).sort();
  if (names.length > 8 || Object.keys(slots).sort().join(',') !== names.join(',')) return null;
  let caption = pattern.template;
  const canonicalSlots: Record<string, string> = {};
  for (const name of names) {
    const choice = slots[name];
    const options = pattern.slots[name];
    if (
      !identifier.test(name) ||
      typeof choice !== 'string' ||
      !identifier.test(choice) ||
      !options ||
      !Object.hasOwn(options, choice)
    )
      return null;
    canonicalSlots[name] = choice;
    caption = caption.replaceAll(`{${name}}`, options[choice]!);
  }
  if (caption.length < 1 || caption.length > 500 || /[{}]/.test(caption)) return null;
  return {
    recipe: {
      version: 1,
      topicId: topicId as string,
      patternId: patternId as string,
      slots: canonicalSlots,
      artId: artId as string,
      animationId: animationId as string,
      characterId: characterId as string,
    },
    caption,
  };
}
