const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

for (const [width, height] of [
  [320, 568],
  [390, 844],
]) {
  test(`community cards link only to exact supported posts at ${width}x${height}`, async (t) => {
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height } });
    const id = '9f1319c1-ee3b-4487-81cb-a726dab77f22';
    await page.route('https://mcp.progamestore.online/v1/community/posts*', (route) =>
      route.fulfill({
        json: {
          posts: [
            {
              game: 'canvas-club',
              gameName: 'Canvas',
              sourceId: id,
              topic: 'art',
              text: 'Drawing',
              url: `https://canvas-club.progamestore.online/?drawing=${id}`,
            },
            {
              game: 'influenca',
              gameName: 'Influenca',
              sourceId: id,
              topic: 'style',
              text: 'Outfit',
              url: `https://influenca.progamestore.online/?post=${id}`,
            },
            {
              game: 'canvas-club',
              gameName: 'Canvas',
              sourceId: id,
              topic: 'art',
              text: 'Unsafe',
              url: 'https://canvas-club.progamestore.online/',
            },
          ],
          next: null,
        },
        headers: { 'Access-Control-Allow-Origin': '*' },
      }),
    );
    await page.setContent(
      '<form id="feed-filter"><input name="game"><input name="topic"></form><p id="feed-status"></p><section id="feed"></section><button id="feed-more"></button>',
    );
    await page.addScriptTag({
      content: fs.readFileSync(path.join(__dirname, 'community.js'), 'utf8'),
    });
    await page.locator('#feed article').nth(2).waitFor();
    assert.equal(
      await page.locator('#feed article').nth(0).locator('a').getAttribute('href'),
      `https://canvas-club.progamestore.online/?drawing=${id}`,
    );
    assert.equal(
      await page.locator('#feed article').nth(1).locator('a').getAttribute('href'),
      `https://influenca.progamestore.online/?post=${id}`,
    );
    assert.equal(await page.locator('#feed article').nth(2).locator('a').count(), 0);
  });
}
