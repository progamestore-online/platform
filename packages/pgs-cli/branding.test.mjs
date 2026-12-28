import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const cli = resolve('dist/index.js');
const forbidden = /\b(?:gas|fgs|fas)\b|FreeGameStore|FreeAppStore/i;

test('built CLI help and scaffold instructions use PGS branding', () => {
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: pgs\b/);
  assert.doesNotMatch(help.stdout, forbidden);

  const dir = mkdtempSync(join(tmpdir(), 'pgs-cli-test-'));
  try {
    const template = join(dir, 'template');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${template}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/progamestore-online/template-turn-based.git',
    };
    execFileSync('git', ['init', '-q', template], { env });
    writeFileSync(join(template, 'README.md'), 'APPNAME');
    execFileSync('git', ['-C', template, 'add', '.'], { env });
    execFileSync('git', ['-C', template, 'commit', '-qm', 'fixture'], { env });
    const init = spawnSync(process.execPath, [cli, 'init', 'my-game'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    assert.equal(init.status, 0, init.stderr);
    const closing = init.stdout.slice(init.stdout.indexOf('Next steps:'));
    assert.match(closing, /pgs check/);
    assert.match(closing, /pgs publish/);
    assert.doesNotMatch(closing, forbidden);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('README uses PGS branding', () => {
  assert.doesNotMatch(readFileSync(new URL('./README.md', import.meta.url), 'utf8'), forbidden);
});
