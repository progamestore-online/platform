/** In-memory prototype only. Callers must supply a trusted resolver and approval gate. */
export interface MemePrototypeRecipe {
  version: 1;
  topicId: string;
  patternId: string;
  slots: Record<string, string>;
  artId: string;
  animationId: string;
  characterId: string;
}

export interface MemePrototypePost {
  postId: string;
  gameId: string;
  recipe: MemePrototypeRecipe;
  caption: string;
  eligibility: 'public';
}

type Resolution = { recipe: MemePrototypeRecipe; caption: string };
type Entry = { post: MemePrototypePost; token: string };

/** Volatile test/prototype store: never bind this to a public production route. */
export class MemeCommunityPrototype {
  private readonly posts = new Map<string, Entry>();
  private readonly removed = new Set<string>();
  private readonly resolve: (input: unknown) => Resolution | null;
  private readonly eligible: (gameId: string) => Promise<boolean>;

  constructor(
    resolve: (input: unknown) => Resolution | null,
    eligible: (gameId: string) => Promise<boolean>,
  ) {
    this.resolve = resolve;
    this.eligible = eligible;
  }

  async publish(gameId: string, input: unknown, retryToken?: string) {
    if (gameId !== 'meme-garden' || !(await this.eligible(gameId))) return null;
    const resolved = this.resolve(input);
    if (!resolved) return null;
    const recipe = resolved.recipe;
    const canonical = JSON.stringify([
      gameId,
      recipe.version,
      recipe.topicId,
      recipe.patternId,
      Object.entries(recipe.slots).sort(([a], [b]) => a.localeCompare(b)),
      recipe.artId,
      recipe.animationId,
      recipe.characterId,
    ]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
    const postId = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    if (this.removed.has(postId)) return null;
    const existing = this.posts.get(postId);
    if (existing)
      return retryToken === existing.token ? { postId, removalToken: existing.token } : null;
    const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
    const removalToken = Array.from(tokenBytes, (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    );
    const post: MemePrototypePost = {
      postId,
      gameId,
      recipe: structuredClone(recipe),
      caption: resolved.caption,
      eligibility: 'public',
    };
    this.posts.set(postId, { post, token: removalToken });
    return { postId, removalToken };
  }

  async list(gameId: string) {
    if (gameId !== 'meme-garden' || !(await this.eligible(gameId))) return [];
    return Array.from(this.posts.values(), ({ post }) => structuredClone(post));
  }

  async detail(gameId: string, postId: string) {
    if (gameId !== 'meme-garden' || !(await this.eligible(gameId))) return null;
    const entry = this.posts.get(postId);
    return entry ? structuredClone(entry.post) : null;
  }

  remove(postId: string, token: string) {
    const entry = this.posts.get(postId);
    if (!entry || token !== entry.token) return false;
    this.posts.delete(postId);
    this.removed.add(postId);
    return true;
  }
}
