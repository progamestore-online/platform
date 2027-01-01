const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
// Preview inputs are deliberately offline and must not be used for deployment.
const PREVIEW = process.env.FIXTURE === '1';
// DIST and the registry path can be overridden via env vars so the test
// suite in test/build.test.mjs can run a parallel build against a temp
// registry without touching real outputs.
const DIST = process.env.FGS_DIST ? path.resolve(process.env.FGS_DIST) : path.join(ROOT, 'dist');
const REGISTRY_PATH = process.env.FGS_REGISTRY_PATH
  ? path.resolve(process.env.FGS_REGISTRY_PATH)
  : path.join(ROOT, 'registry.json');

// Inventory refresh is opt-in until the MCP Worker is released.
(async () => {
  const { loadInventory } = require('./inventory.cjs');
  // Read registry
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  const games = await loadInventory(registry.games, {
    url: PREVIEW || process.env.FGS_REGISTRY_PATH ? '' : process.env.PGS_INVENTORY_URL,
    cachePath: process.env.PGS_INVENTORY_CACHE,
  });

  // Registry shape validator — stop malformed/malicious entries at build time.
  const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
  const COLOR_RE = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
  const URL_RE = /^https:\/\/[a-z0-9.-]+\.progamestore\.online(?:\/.*)?$/;
  function safeText(s, max) {
    return (
      typeof s === 'string' &&
      s.length > 0 &&
      s.length <= max &&
      !Array.from(s).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
    );
  }
  function validateRegistry(items) {
    const errors = [];
    const seenIds = new Set();
    for (const g of items) {
      if (!g.id || !ID_RE.test(g.id)) errors.push(`bad id: ${JSON.stringify(g.id)}`);
      else if (seenIds.has(g.id)) errors.push(`duplicate id: ${JSON.stringify(g.id)}`);
      else seenIds.add(g.id);
      if (!safeText(g.name, 80))
        errors.push(`${g.id}: name must be 1-80 chars without control chars`);
      if (!g.appUrl || !URL_RE.test(g.appUrl))
        errors.push(
          `${g.id}: appUrl must be https://*.progamestore.online, got ${JSON.stringify(g.appUrl)}`,
        );
      if (g.iconBg && !COLOR_RE.test(g.iconBg))
        errors.push(`${g.id}: iconBg must be a #hex color, got ${JSON.stringify(g.iconBg)}`);
      if (g.category != null && !safeText(g.category, 80))
        errors.push(`${g.id}: bad category ${JSON.stringify(g.category)}`);
      if (g.description != null && !safeText(g.description, 500))
        errors.push(`${g.id}: description must be 1-500 chars without control chars`);
      if (g.developer != null && !safeText(g.developer, 60))
        errors.push(`${g.id}: bad developer ${JSON.stringify(g.developer)}`);
      if (g.author != null && !safeText(g.author, 60))
        errors.push(`${g.id}: bad author ${JSON.stringify(g.author)}`);
      if (
        g.repo != null &&
        (typeof g.repo !== 'string' || g.repo.length > 100 || !/^[\w.-]+\/[\w.-]+$/.test(g.repo))
      ) {
        errors.push(`${g.id}: repo must be "owner/name", got ${JSON.stringify(g.repo)}`);
      }
    }
    if (errors.length) {
      console.error('Registry validation failed:\n  - ' + errors.join('\n  - '));
      process.exit(1);
    }
  }
  validateRegistry(games);

  // Read templates
  const indexTemplate = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
  const detailTemplate = fs.readFileSync(path.join(ROOT, 'templates', 'game-detail.html'), 'utf8');

  // Helper: format category label (brain-training -> Brain Training)
  function categoryLabel(cat) {
    return cat
      .split('-')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  }

  // Helper: type label
  function typeLabel(type) {
    return type === 'standalone' ? 'Standalone (works offline)' : 'Connected (requires internet)';
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function gameIcon(game) {
    return game.id === 'kpop-world' && game.icon === '&#127908;'
      ? game.icon
      : escapeHtml(game.name.charAt(0).toUpperCase());
  }

  // A production build must start with an empty output directory.
  if (!PREVIEW && fs.existsSync(DIST) && fs.readdirSync(DIST).length > 0) {
    throw new Error('Production output directory must be empty');
  }

  // Ensure dist directories exist
  fs.mkdirSync(path.join(DIST, 'games'), { recursive: true });

  // --- Generate index.html ---

  // Build game cards — compact letter-badge layout, Figma 2026
  const gameCards = games
    .map((game) => {
      const iconBg = escapeHtml(game.iconBg || '#9333ea');
      return `        <article class="game-card" data-category="${escapeHtml(game.category)}" data-title="${escapeHtml(game.name.toLowerCase())}" data-description="${escapeHtml(game.description.toLowerCase())}">
          <a class="game-card-info" href="/games/${escapeHtml(game.id)}.html">
            <span class="game-icon" style="background: ${iconBg}" aria-hidden="true">${gameIcon(game)}</span>
            <span class="game-card-copy"><span class="game-title">${escapeHtml(game.name)}</span><span class="game-category">${escapeHtml(categoryLabel(game.category))}</span><span class="game-description">${escapeHtml(game.description)}</span></span>
          </a>
          <a href="${escapeHtml(game.appUrl)}" target="_blank" rel="noopener" class="play-link" aria-label="Play ${escapeHtml(game.name)} (opens in a new tab)">Play</a>
        </article>`;
    })
    .join('\n\n');

  // SHA-256 of the inline no-flash theme bootstrap so CSP can whitelist it
  // without 'unsafe-inline'. The bootstrap is the first <script> inside <head>.
  const inlineScriptMatch = indexTemplate.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/);
  if (!inlineScriptMatch) {
    console.error('Could not locate the inline bootstrap <script> for CSP hashing');
    process.exit(1);
  }
  const inlineScriptHash =
    'sha256-' + crypto.createHash('sha256').update(inlineScriptMatch[1]).digest('base64');

  const indexHtml = indexTemplate
    .replaceAll('{{INLINE_SCRIPT_HASH}}', inlineScriptHash)
    .replaceAll('{{GAMES_GRID}}', gameCards)
    .replaceAll('{{GAMES_COUNT}}', String(games.length));

  // --- Generate game detail pages ---
  // Wrapped in async IIFE because this file is CJS (no top-level await).

  fs.writeFileSync(path.join(DIST, 'index.html'), indexHtml);

  games.forEach((game) => {
    const offline = game.type === 'standalone' ? 'Yes' : 'When cached';
    const account = game.type === 'standalone' ? 'Not required' : 'Not required';
    // XSS defense: every user-facing field that's not pre-validated to a
    // safe shape (id, iconBg, appUrl all pass the validator above) is
    // escaped here. NAME / DESCRIPTION / AUTHOR / DEVELOPER are free-form.
    const html = detailTemplate
      .replace(/\{\{NAME\}\}/g, escapeHtml(game.name))
      .replace(/\{\{NAME_LOWER\}\}/g, escapeHtml(game.name.toLowerCase()))
      .replace(/\{\{ID\}\}/g, escapeHtml(game.id))
      .replace(/\{\{ICON\}\}/g, gameIcon(game))
      .replace(/\{\{ICON_BG\}\}/g, escapeHtml(game.iconBg))
      .replace(/\{\{CATEGORY_LABEL\}\}/g, escapeHtml(categoryLabel(game.category)))
      .replace(/\{\{DESCRIPTION\}\}/g, escapeHtml(game.description))
      .replace(/\{\{APP_URL\}\}/g, escapeHtml(game.appUrl))
      .replace(/\{\{REPO\}\}/g, escapeHtml(game.repo))
      .replace(/\{\{TYPE_LABEL\}\}/g, escapeHtml(typeLabel(game.type)))
      .replace(/\{\{DEVELOPER\}\}/g, escapeHtml(game.developer || 'ProGameStore'))
      .replace(/\{\{AUTHOR\}\}/g, escapeHtml(game.author || game.developer || 'ProGameStore'))
      .replace(/\{\{OFFLINE\}\}/g, offline)
      .replace(/\{\{ACCOUNT\}\}/g, account);

    fs.writeFileSync(path.join(DIST, 'games', `${game.id}.html`), html);
  });

  // --- Generate sitemap.xml ---

  const sitemapEntries = [
    '  <url><loc>https://progamestore.online/</loc><priority>1.0</priority></url>',
    '  <url><loc>https://progamestore.online/about</loc><priority>0.8</priority></url>',
    '  <url><loc>https://progamestore.online/pricing</loc><priority>0.9</priority></url>',
    '  <url><loc>https://progamestore.online/guidelines</loc><priority>0.7</priority></url>',
    '  <url><loc>https://progamestore.online/privacy</loc><priority>0.5</priority></url>',
    '  <url><loc>https://progamestore.online/terms</loc><priority>0.5</priority></url>',
    '  <url><loc>https://progamestore.online/get-started</loc><priority>0.9</priority></url>',
    '  <url><loc>https://progamestore.online/build-with-ai</loc><priority>0.8</priority></url>',
    '  <url><loc>https://progamestore.online/docs</loc><priority>0.8</priority></url>',
    // on PGS yet. Re-add their entries once the pages exist.
    ...games.map(
      (game) =>
        `  <url><loc>https://progamestore.online/games/${game.id}</loc><priority>0.9</priority></url>`,
    ),
  ];

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapEntries.join('\n')}
</urlset>
`;

  fs.writeFileSync(path.join(DIST, 'sitemap.xml'), sitemap);

  // --- Copy static assets ---

  const filesToCopy = [
    'style.css',
    'catalogue.css',
    'catalogue.js',
    'community.html',
    'community.js',
    'community.css',
    'search.js',
    'storefront.js',
    'theme.js',
    'quality.js',
    'favicon.svg',
    'og-image.png',
    'manifest.json',
    'apple-touch-icon.png',
    'icon-192.png',
    'icon-512.png',
    'robots.txt',
    '404.html',
    'about.html',
    'contribute.html',
    'guidelines.html',
    'leaderboard.html',
    'privacy.html',
    'terms.html',
    'build-with-ai.html',
    'pricing.html',
    'get-started.html',
    'docs.html',
    'llms.txt',
    'SKILLS.md',
    'skills.md',
  ];

  // Security headers via CF Pages _headers (must be HTTP headers, not meta tags).
  fs.writeFileSync(
    path.join(DIST, '_headers'),
    [
      '/*',
      '  X-Frame-Options: DENY',
      '  X-Content-Type-Options: nosniff',
      '  Referrer-Policy: strict-origin-when-cross-origin',
      '  Permissions-Policy: geolocation=(), microphone=(), camera=()',
      "  Content-Security-Policy: frame-ancestors 'none'",
      '',
    ].join('\n'),
  );

  filesToCopy.forEach((file) => {
    const src = path.join(ROOT, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(DIST, file));
    }
  });

  fs.cpSync(path.join(ROOT, 'fonts'), path.join(DIST, 'fonts'), { recursive: true });

  // AI tool guides under /ai/<slug>.html.
  const aiSrcDir = path.join(ROOT, 'ai');
  if (fs.existsSync(aiSrcDir)) {
    const aiDestDir = path.join(DIST, 'ai');
    fs.mkdirSync(aiDestDir, { recursive: true });
    for (const f of fs.readdirSync(aiSrcDir)) {
      if (!f.endsWith('.html')) continue;
      fs.copyFileSync(path.join(aiSrcDir, f), path.join(aiDestDir, f));
    }
  }

  const header = fs.readFileSync(path.join(ROOT, 'templates', 'header.html'), 'utf8');
  const footer = fs.readFileSync(path.join(ROOT, 'templates', 'footer.html'), 'utf8');
  const applyChrome = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) applyChrome(file);
      else if (entry.isFile() && entry.name.endsWith('.html')) {
        const html = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(
          file,
          html
            .replace(/<header>[\s\S]*?<\/header>/i, header)
            .replace(/<footer>[\s\S]*?<\/footer>/i, footer),
        );
      }
    }
  };
  applyChrome(DIST);

  if (PREVIEW) {
    const markHtml = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) markHtml(file);
        else if (entry.isFile() && entry.name.endsWith('.html')) {
          fs.writeFileSync(
            file,
            '<!-- PREVIEW BUILD - not for production -->\n' + fs.readFileSync(file, 'utf8'),
          );
        }
      }
    };
    markHtml(DIST);
    fs.writeFileSync(
      path.join(DIST, 'PREVIEW-NOT-FOR-DEPLOYMENT.txt'),
      'Offline fixture preview only. Do not deploy.\n',
    );
  }

  console.log(`Built ${games.length} game cards into dist/index.html`);
  console.log(`Generated ${games.length} detail pages in dist/games/`);
  console.log('Generated dist/sitemap.xml');
  console.log('Copied static assets');
})().catch((err) => {
  console.error('build failed:', err);
  process.exit(1);
});
