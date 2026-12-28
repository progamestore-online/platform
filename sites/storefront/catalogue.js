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
    cards.forEach((card) => {
      const matches =
        (category === 'all' || card.dataset.category === category) &&
        card.dataset.search.includes(query);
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
