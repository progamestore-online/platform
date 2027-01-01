import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

test('the production smoke and release pilot have explicit schedules and manual dispatch', async () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  const files = (await readdir(directory)).filter((file) => /\.ya?ml$/.test(file));
  const expected = new Map([
    ['prod-smoke.yml', '23 4 * * *'],
    ['release-canvas-club.yml', '11,26,41,56 * * * *'],
  ]);
  const scheduled = [];
  for (const file of files) {
    const contents = await readFile(new URL(file, directory), 'utf8');
    if (/^\s+schedule\s*:/m.test(contents)) {
      scheduled.push(file);
      const cron = contents.match(/^\s+- cron: ['"]([^'"]+)['"]\s*$/m)?.[1];
      assert.equal(cron, expected.get(file), file);
      assert.equal((contents.match(/^\s+- cron:/gm) ?? []).length, 1);
      assert.match(contents, /^\s+workflow_dispatch\s*:/m);
    }
  }
  assert.deepEqual(scheduled.sort(), [...expected.keys()].sort());
});
