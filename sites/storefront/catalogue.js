(() => {
  const search = document.getElementById('game-search');
  if (!search) return;
  const cards = [...document.querySelectorAll('.game-card')];
  const buttons = [...document.querySelectorAll('.filter-btn')];
  const empty = document.getElementById('search-empty');
  const count = document.getElementById('result-count');
  let category = 'all';
  function update() {
    const query = search.value.trim().toLowerCase();
    let visible = 0;
    const words = query.match(/[\p{L}\p{N}]+/gu) || [];
    const grid = document.getElementById('games-grid');
    cards.sort(
      (a, b) => Number(b.dataset.title.includes(query)) - Number(a.dataset.title.includes(query)),
    );
    cards.forEach((card) => {
      const matches =
        (category === 'all' || card.dataset.category === category) &&
        (!query ||
          card.dataset.title.includes(query) ||
          (words.length > 0 &&
            words.every((word) =>
              (card.dataset.description.match(/[\p{L}\p{N}]+/gu) || []).includes(word),
            )));
      grid.appendChild(card);
      card.hidden = !matches;
      if (matches) visible++;
    });
    count.textContent = `${visible} ${visible === 1 ? 'game' : 'games'}`;
    empty.hidden = visible !== 0;
  }
  search.addEventListener('input', update);
  buttons.forEach((button) => {
    button.addEventListener('click', () => {
      category = button.dataset.category;
      buttons.forEach((item) => {
        const active = item === button;
        item.classList.toggle('active', active);
        item.setAttribute('aria-pressed', String(active));
      });
      update();
    });
  });
  const query = new URLSearchParams(location.search).get('q');
  if (query) search.value = query;
  update();
})();
