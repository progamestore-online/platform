const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = __dirname;
const allowedRepos = new Set([
  'platform',
  'chess',
  'checkers',
  'pong',
  'storefront',
  'template-turn-based',
  'template-realtime',
  'template-3d-persistent',
]);

function validateLinks(content) {
  for (const match of content.matchAll(
    /https?:\/\/github\.com\/progamestore-online\/([^\s/"'<>?#)]+)/gi,
  )) {
    assert.ok(
      allowedRepos.has(match[1].replace(/\.git$/, '').toLowerCase()),
      `Unexpected repository: ${match[0]}`,
    );
  }
  for (const match of content.matchAll(/https?:\/\/([^\s/"'<>?#)]+)(?:\/[^\s"'<>)]*)?/gi)) {
    const host = match[1].toLowerCase();
    if (host.startsWith('mcp.') || /\/mcp(?:[/?#]|$)/i.test(match[0])) {
      assert.equal(host, 'mcp.progamestore.online', `Unexpected MCP host: ${host}`);
    }
  }
}

test('link guard rejects unknown repositories and MCP hosts', () => {
  assert.throws(() => validateLinks('https://github.com/progamestore-online/missing'));
  assert.throws(() => validateLinks('https://mcp.freeappstore.online/mcp'));
  assert.doesNotThrow(() =>
    validateLinks(
      'https://github.com/progamestore-online/platform/issues https://mcp.progamestore.online/mcp',
    ),
  );
});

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
  const publicTextFiles = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const target = path.join(dir, entry.name);
      return entry.isDirectory()
        ? publicTextFiles(target)
        : /\.(?:html|txt|md)$/.test(entry.name)
          ? [target]
          : [];
    });
  for (const file of publicTextFiles(output)) validateLinks(fs.readFileSync(file, 'utf8'));
  const llms = fs.readFileSync(path.join(output, 'llms.txt'), 'utf8');
  assert.match(llms, /Chess, Checkers and Pong are live/);
  assert.doesNotMatch(llms, /pre-launch|Stripe|coming soon/i);
  const chess = JSON.parse(fs.readFileSync(path.join(root, 'registry.json'), 'utf8')).games.find(
    (game) => game.id === 'chess',
  );
  assert.ok(chess.features.includes('Online multiplayer chess'));
  assert.doesNotMatch(
    chess.features.join(' '),
    /Stockfish|Lichess|Voice control|Cross-device sync/i,
  );
  for (const name of ['about.html', 'get-started.html', 'build-with-ai.html', 'guidelines.html']) {
    const content = fs.readFileSync(path.join(output, name), 'utf8');
    assert.doesNotMatch(
      content,
      /auto-provisions|provisions everything|template-game-|48 hours|\/submissions/i,
    );
  }
  const index = fs.readFileSync(path.join(output, 'index.html'), 'utf8');
  for (const id of ['chess', 'checkers', 'pong', 'kpop-world']) {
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

test('production builds are offline, reproducible, and share site navigation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgs-repro-'));
  try {
    const guard = path.join(dir, 'guard.cjs');
    fs.writeFileSync(
      guard,
      "require('https').request = () => { throw new Error('network used'); };\n",
    );
    const outputs = ['one', 'two'].map((name) => {
      const output = path.join(dir, name);
      const result = spawnSync(process.execPath, ['--require', guard, 'build.js'], {
        cwd: root,
        env: { ...process.env, FIXTURE: '', FGS_DIST: output },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      return output;
    });
    const files = (dir, prefix = '') =>
      fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((e) =>
          e.isDirectory()
            ? files(path.join(dir, e.name), path.join(prefix, e.name))
            : [path.join(prefix, e.name)],
        );
    for (const file of files(outputs[0])) {
      assert.deepEqual(
        fs.readFileSync(path.join(outputs[0], file)),
        fs.readFileSync(path.join(outputs[1], file)),
        file,
      );
    }
    const sitemap = fs.readFileSync(path.join(outputs[0], 'sitemap.xml'), 'utf8');
    assert.doesNotMatch(sitemap, /\.html<\/loc>/);
    assert.match(sitemap, /\/games\/pong<\/loc>/);
    assert.match(sitemap, /\/games\/kpop-world<\/loc>/);
    const html = files(outputs[0]).filter((file) => file.endsWith('.html'));
    const chrome = html.map((file) => {
      const content = fs.readFileSync(path.join(outputs[0], file), 'utf8');
      return [
        content.match(/<header>[\s\S]*?<\/header>/)?.[0],
        content.match(/<footer>[\s\S]*?<\/footer>/)?.[0],
      ];
    });
    for (const item of chrome) assert.deepEqual(item, chrome[0]);
    assert.ok(chrome[0][0] && chrome[0][1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
