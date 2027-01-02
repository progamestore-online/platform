const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { chromium } = require('playwright');

for (const width of [375, 1280]) {
  test(`storefront browser flows at ${width}px`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgs-browser-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const result = spawnSync(process.execPath, ['build.js'], {
      cwd: __dirname,
      env: { ...process.env, FGS_DIST: dir, FIXTURE: '' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const server = http.createServer((req, res) => {
      let name = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (name === '/') name = '/index.html';
      else if (!path.extname(name)) name += '.html';
      const file = path.join(dir, name);
      if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) {
        res.statusCode = 404;
        return res.end(fs.readFileSync(path.join(dir, '404.html')));
      }
      const ext = path.extname(file);
      res.setHeader(
        'Content-Type',
        { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[ext] ||
          'application/octet-stream',
      );
      fs.createReadStream(file).pipe(res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: 'light' });
    const base = `http://127.0.0.1:${server.address().port}`;
    await page.goto(base);
    assert.equal(await page.locator('.game-card:visible').count(), 5);
    await page.locator('#game-search').fill('k-pop');
    assert.deepEqual(await page.locator('.game-card:visible .game-title').allTextContents(), [
      'K-pop World Pro',
    ]);
    assert.equal(await page.locator('.game-card:visible .game-icon').textContent(), '\u{1f3a4}');
    await page.locator('#game-search').fill('');
    await page.locator('[data-category="simulation"].filter-btn').click();
    assert.deepEqual(await page.locator('.game-card:visible .game-title').allTextContents(), [
      'K-pop World Pro',
      'Pop World',
    ]);
    await page.locator('[data-category="all"].filter-btn').click();
    await page.locator('#game-search').fill('pon');
    assert.deepEqual(await page.locator('.game-card:visible .game-title').allTextContents(), [
      'Pong',
    ]);
    await page.locator('#game-search').fill('opponent');
    assert.equal(await page.locator('.game-card:visible').count(), 1);
    await page.locator('#game-search').fill('');
    await page.locator('[data-category="strategy"].filter-btn').click();
    assert.equal(await page.locator('.game-card:visible').count(), 2);
    await page.locator('#game-search').fill('nothing matches');
    assert.equal(await page.locator('#search-empty').isVisible(), true);
    await page.locator('#themeToggle').click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.locator('#themeToggle').click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    const games = JSON.parse(fs.readFileSync(path.join(__dirname, 'registry.json'))).games;
    for (const game of games) {
      await page.goto(base);
      assert.equal(
        await page.locator(`a[aria-label^="Play ${game.name}"]`).getAttribute('href'),
        game.appUrl,
      );
      await page.goto(`${base}/games/${game.id}`);
      assert.equal(await page.locator('h1').textContent(), game.name);
      assert.equal(await page.locator('.detail-play').getAttribute('href'), game.appUrl);
      if (game.id === 'kpop-world') {
        assert.equal(await page.locator('.detail-heading .game-icon').textContent(), '\u{1f3a4}');
        assert.equal(
          await page.locator('a[href*="github.com/progamestore-online/kpop-world"]').count(),
          0,
        );
        assert.doesNotMatch(await page.locator('main').innerText(), /\$\d|\bprice\b|\btrial\b/i);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
    }
    const response = await page.goto(`${base}/nonexistent`);
    assert.equal(response.status(), 404);
    assert.match(await page.locator('h1').textContent(), /not found/i);
  });
}
