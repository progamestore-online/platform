const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('documented SDK exports match the source entry point', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '../../packages/games-sdk/src/index.ts'),
    'utf8',
  );
  const docs = fs.readFileSync(path.join(__dirname, 'docs.html'), 'utf8');
  const list = docs.match(/<h2>Full Exports<\/h2>\s*<pre><code>([\s\S]*?)<\/code><\/pre>/);
  assert.ok(list, 'full exports list exists');
  const names = (text) =>
    [...text.matchAll(/export\s+(?:type\s+)?\{([^}]+)\}/g)]
      .flatMap((match) => match[1].split(',').map((name) => name.trim().replace(/^type\s+/, '')))
      .filter(Boolean)
      .sort();
  assert.deepEqual(names(list[1]), names(source));
});
