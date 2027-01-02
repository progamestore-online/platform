import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') {
      return {
        url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
        shortCircuit: true,
      };
    }
    return specifier.startsWith('.') &&
      specifier.endsWith('.js') &&
      context.parentURL?.includes('/src/')
      ? next(`${specifier.slice(0, -3)}.ts`, context)
      : next(specifier, context);
  },
});
const { CommunityFeed } = await import('../src/community-feed.ts');
const { platformGuide } = await import('../src/tools/guide.ts');

function feed() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query, ...args) {
      if (args.length === 0 && /^\s*CREATE/i.test(query)) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const storage = { sql, transactionSync: (run) => run() };
  return { db, posts: new CommunityFeed({ storage }, {}) };
}
const entry = (sourceId, author) => ({
  sourceId,
  topic: 'drawing',
  text: 'Rain',
  author,
  path: `/?drawing=${sourceId}`,
});

test('names from a sign-in on older Canvas Club posts are kept but never given out', async () => {
  const { db, posts } = feed();
  await posts.add('canvas-club', 'Canvas Club', entry('old', 'Realfirst'));
  await posts.add('influenca', 'Influenca', entry('character', 'Zara Snow'));
  db.exec("UPDATE community_posts SET posted_at = '2027-01-01T10:00:00.000Z'");
  await posts.add('canvas-club', 'Canvas Club', entry('new', 'Sunny Otter'));
  db.exec(
    "UPDATE community_posts SET posted_at = '2027-01-02T12:00:00.000Z' WHERE source_id = 'new'",
  );

  const authors = Object.fromEntries(
    (await posts.list({})).posts.map((post) => [post.sourceId, post.author]),
  );
  assert.deepEqual(authors, { old: undefined, character: 'Zara Snow', new: 'Sunny Otter' });
  assert.equal((await posts.get('canvas-club', 'old')).author, undefined);
  assert.equal(
    (await posts.add('canvas-club', 'Canvas Club', entry('old', 'Realfirst'))).author,
    undefined,
    'a repeated post does not bring the name back',
  );
  assert.equal(
    db.prepare("SELECT author FROM community_posts WHERE source_id = 'old'").get().author,
    'Realfirst',
    'nothing is deleted',
  );
});

test('the guide for new games says to hide who players are', () => {
  assert.match(platformGuide, /every game hides who its players are/);
});
