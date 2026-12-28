/**
 * ProGameStore storefront interactions:
 *   - mode tabs (AI Assistant / Simple Search)
 *   - sort tabs (visual only)
 *   - split-pane preview (load game iframe on ≥1024px, navigate to about on <1024px)
 *   - ?game=<id> deep link, plus a fullscreen toolbar button (games need it)
 *
 * Theme toggle + mobile nav are handled by theme.js so they apply on every page.
 * Vendored — each store ships its own copy.
 */
(() => {
  // ---------- Mode tabs ----------
  (() => {
    const aiWrap = document.getElementById('aiInputWrap');
    const searchWrap = document.getElementById('searchInputWrap');
    const aiInput = document.getElementById('ai-prompt');
    if (!aiWrap || !searchWrap) return;

    document.querySelectorAll('.mode-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.mode-tab').forEach((t) => {
          t.classList.remove('active');
          t.setAttribute('aria-selected', 'false');
        });
        tab.classList.add('active');
        tab.setAttribute('aria-selected', 'true');
        const mode = tab.dataset.mode;
        if (mode === 'ai') {
          aiWrap.hidden = false;
          searchWrap.hidden = true;
          if (aiInput) aiInput.focus();
        } else {
          aiWrap.hidden = true;
          searchWrap.hidden = false;
          const sb = document.getElementById('storefront-search');
          if (sb) sb.focus();
        }
      });
    });

    if (aiInput) {
      aiInput.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || !aiInput.value.trim()) return;
        e.preventDefault();
        const sb = document.getElementById('storefront-search');
        if (!sb) return;
        sb.value = aiInput.value;
        sb.dispatchEvent(new Event('input', { bubbles: true }));
        const searchTab = document.querySelector('.mode-tab[data-mode="search"]');
        if (searchTab) searchTab.click();
      });
    }
  })();

  // ---------- Sort tabs (visual only) ----------
  document.querySelectorAll('.apps-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.apps-tab').forEach((t) => {
        t.classList.remove('active');
        t.setAttribute('aria-selected', 'false');
      });
      tab.classList.add('active');
      tab.setAttribute('aria-selected', 'true');
    });
  });

  // ---------- Split-pane preview ----------
  (() => {
    const pane = document.getElementById('previewPane');
    if (!pane) return;
    const SPLIT_MQ = window.matchMedia('(min-width: 1024px)');
    const frame = document.getElementById('previewFrame');
    const empty = document.getElementById('previewEmpty');
    const title = document.getElementById('previewTitle');
    const btnNewTab = document.getElementById('previewNewTab');
    const btnAbout = document.getElementById('previewAbout');
    const btnClose = document.getElementById('previewClose');
    const btnFullscreen = document.getElementById('previewFullscreen');
    let current = null;
    let loadTimeout = null;
    let loadToken = 0;

    const emptyTitleEl = empty && empty.querySelector('.empty-title');
    const emptyTipEl = empty && empty.querySelector('.empty-tip');
    const ORIGINAL_EMPTY_TITLE = emptyTitleEl ? emptyTitleEl.textContent : '';
    const ORIGINAL_EMPTY_TIP_HTML = emptyTipEl ? emptyTipEl.innerHTML : '';

    /* SECURITY: the iframe loads game URLs under *.progamestore.online — all
     * first-party today. Sandbox allows same-origin + scripts because games need
     * their own state (high scores, save files) and gamepad/fullscreen APIs.
     * Revisit before opening third-party game submissions. */
    function restoreEmpty() {
      if (emptyTitleEl) emptyTitleEl.textContent = ORIGINAL_EMPTY_TITLE;
      if (emptyTipEl) emptyTipEl.innerHTML = ORIGINAL_EMPTY_TIP_HTML;
      if (empty) empty.classList.remove('is-error');
    }

    function showLoadError(meta) {
      if (loadTimeout) {
        clearTimeout(loadTimeout);
        loadTimeout = null;
      }
      pane.classList.remove('is-loading');
      frame.hidden = true;
      if (empty) {
        empty.hidden = false;
        empty.classList.add('is-error');
        if (emptyTitleEl)
          emptyTitleEl.textContent = (meta.name || 'This game') + " can't embed here";
        if (emptyTipEl)
          emptyTipEl.innerHTML =
            'It blocks iframes. Click <strong>↗ New tab</strong> to launch it normally.';
      }
    }

    function activate(card) {
      document.querySelectorAll('.app-card.compact.is-active').forEach((c) => {
        c.classList.remove('is-active');
      });
      if (card) card.classList.add('is-active');
    }

    function setTitle(name, url) {
      let host = '';
      try {
        host = url ? new URL(url).host : '';
      } catch (e) {}
      title.innerHTML = '';
      title.appendChild(document.createTextNode(name || 'No game selected'));
      if (host) {
        const hs = document.createElement('span');
        hs.className = 'preview-host';
        hs.textContent = host;
        title.appendChild(hs);
      }
    }

    function setUrlParam(value) {
      try {
        const u = new URL(window.location.href);
        if (value) u.searchParams.set('game', value);
        else u.searchParams.delete('game');
        history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
      } catch (e) {}
    }

    function loadInPane(meta, card) {
      current = meta;
      restoreEmpty();
      pane.classList.add('is-loading');
      frame.hidden = false;
      empty.hidden = true;
      btnNewTab.hidden = false;
      if (btnAbout) btnAbout.hidden = !meta.aboutUrl;
      if (btnFullscreen) btnFullscreen.hidden = false;
      btnClose.hidden = false;
      setTitle(meta.name, meta.url);
      activate(card);
      setUrlParam(meta.id);

      // Pre-flight reachability — catches DNS / network errors that the
      // iframe load event misses (browsers fire `load` on their own error pages).
      const token = ++loadToken;
      fetch(meta.url, { method: 'GET', mode: 'no-cors', cache: 'no-store', credentials: 'omit' })
        .then(() => {
          if (token !== loadToken) return;
          frame.src = meta.url;
          if (loadTimeout) clearTimeout(loadTimeout);
          loadTimeout = setTimeout(() => {
            showLoadError(meta);
          }, 10000);
          frame.addEventListener('load', function once() {
            pane.classList.remove('is-loading');
            frame.removeEventListener('load', once);
            if (loadTimeout) {
              clearTimeout(loadTimeout);
              loadTimeout = null;
            }
          });
        })
        .catch(() => {
          if (token !== loadToken) return;
          showLoadError(meta);
        });
    }

    function clearPane() {
      current = null;
      loadToken++;
      if (loadTimeout) {
        clearTimeout(loadTimeout);
        loadTimeout = null;
      }
      frame.removeAttribute('src');
      frame.hidden = true;
      empty.hidden = false;
      restoreEmpty();
      btnNewTab.hidden = true;
      if (btnAbout) btnAbout.hidden = true;
      if (btnFullscreen) btnFullscreen.hidden = true;
      btnClose.hidden = true;
      setTitle(null, '');
      activate(null);
      pane.classList.remove('is-loading');
      setUrlParam(null);
    }

    function cardMeta(card) {
      const cta = card.querySelector('.app-cta');
      const name = card.querySelector('.app-name');
      let nameText = 'Game';
      if (name) {
        let n = name.firstChild;
        while (n && n.nodeType !== Node.TEXT_NODE) n = n.nextSibling;
        nameText = (n && n.textContent.trim()) || name.textContent.trim();
      }
      return {
        id: card.dataset.id || '',
        name: nameText,
        url: cta ? cta.getAttribute('href') : null,
        aboutUrl: card.dataset.about || null,
      };
    }

    document.querySelectorAll('#apps-grid .app-card.compact').forEach((card) => {
      const aboutUrl = card.dataset.about;
      card.style.cursor = 'pointer';
      card.addEventListener('click', (e) => {
        const onCta = !!e.target.closest('.app-cta');
        if (SPLIT_MQ.matches) {
          e.preventDefault();
          loadInPane(cardMeta(card), card);
          return;
        }
        if (!onCta && aboutUrl) window.location.href = aboutUrl;
      });
    });

    if (btnNewTab)
      btnNewTab.addEventListener('click', () => {
        if (current && current.url) window.open(current.url, '_blank', 'noopener');
      });
    if (btnAbout)
      btnAbout.addEventListener('click', () => {
        if (current && current.aboutUrl) window.location.href = current.aboutUrl;
      });
    if (btnClose) btnClose.addEventListener('click', clearPane);
    if (btnFullscreen)
      btnFullscreen.addEventListener('click', () => {
        if (frame.requestFullscreen) frame.requestFullscreen();
        else if (frame.webkitRequestFullscreen) frame.webkitRequestFullscreen();
      });

    // Deep link: ?game=<id> (also accept ?app= for cross-store URLs from FAS).
    try {
      const params = new URLSearchParams(window.location.search);
      const wantId = params.get('game') || params.get('app');
      if (wantId && SPLIT_MQ.matches) {
        const match = document.querySelector(
          '#apps-grid .app-card.compact[data-id="' + CSS.escape(wantId) + '"]',
        );
        if (match) loadInPane(cardMeta(match), match);
      }
    } catch (e) {}

    if (SPLIT_MQ.addEventListener) {
      SPLIT_MQ.addEventListener('change', (e) => {
        if (!e.matches) activate(null);
      });
    }
  })();
})();
