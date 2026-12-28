import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

test('only production smoke is scheduled, daily, and remains manually runnable', async () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  const files = (await readdir(directory)).filter((file) => /\.ya?ml$/.test(file));
  const scheduled = [];
  for (const file of files) {
    const contents = await readFile(new URL(file, directory), 'utf8');
    if (/^\s+schedule\s*:/m.test(contents)) {
      scheduled.push(file);
      assert.match(contents, /^\s+- cron: ['"]23 4 \* \* \*['"]\s*$/m);
      assert.equal((contents.match(/^\s+- cron:/gm) ?? []).length, 1);
      assert.match(contents, /^\s+workflow_dispatch\s*:/m);
    }
  }
  assert.deepEqual(scheduled, ['prod-smoke.yml']);
});
