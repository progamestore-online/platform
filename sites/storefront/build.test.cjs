const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = __dirname;
test('fixture build is offline and production refuses its output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgs-build-test-'));
  const guard = path.join(dir, 'network-guard.cjs');
  fs.writeFileSync(
    guard,
    "require('https').request = () => { throw new Error('network used'); };\n",
  );
  const output = path.join(dir, 'out');
  const build = (fixture) =>
    spawnSync(process.execPath, ['--require', guard, 'build.js'], {
      cwd: root,
      env: { ...process.env, FIXTURE: fixture ? '1' : '', FGS_DIST: output, TZ: 'UTC' },
      encoding: 'utf8',
    });
  const preview = build(true);
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(fs.existsSync(path.join(output, 'PREVIEW-NOT-FOR-DEPLOYMENT.txt')));
  assert.ok(!fs.existsSync(path.join(output, 'data')));
  assert.ok(!fs.existsSync(path.join(output, 'audit-fixture')));
  const htmlFiles = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const target = path.join(dir, entry.name);
      return entry.isDirectory() ? htmlFiles(target) : entry.name.endsWith('.html') ? [target] : [];
    });
  for (const file of htmlFiles(output)) {
    assert.match(fs.readFileSync(file, 'utf8'), /<script src="\/theme\.js"/, file);
  }
  const index = fs.readFileSync(path.join(output, 'index.html'), 'utf8');
  for (const id of ['chess', 'checkers', 'pong']) {
    assert.match(index, new RegExp(`href="/games/${id}\\.html"`));
    assert.match(index, new RegExp(`href="https://${id}\\.progamestore\\.online"`));
  }
  assert.match(index, /id="game-search"/);
  assert.match(index, /id="search-empty"[^>]*hidden/);
  assert.doesNotMatch(index, /\btrial\b|\$\d/i);
  const detail = fs.readFileSync(path.join(output, 'games', 'chess.html'), 'utf8');
  assert.match(detail, /^<!-- PREVIEW BUILD/);
  assert.doesNotMatch(detail, /"price"|\btrial\b/i);
  const production = build(false);
  assert.notEqual(production.status, 0);
  assert.match(production.stderr, /Production output directory must be empty/);
});
