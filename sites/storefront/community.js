const endpoint = 'https://mcp.progamestore.online/v1/community/posts';
const form = document.querySelector('#feed-filter');
const feed = document.querySelector('#feed');
const status = document.querySelector('#feed-status');
const more = document.querySelector('#feed-more');
let next;
let active;

function append(parent, tag, title) {
  const item = document.createElement(tag);
  if (title) item.textContent = title;
  parent.append(item);
  return item;
}

function gameUrl(value, game) {
  try {
    const url = new URL(value);
    return url.origin === `https://${game}.progamestore.online` ? url.href : '';
  } catch {
    return '';
  }
}

function card(post) {
  const item = append(feed, 'article');
  const link = gameUrl(post.url, post.game);
  const preview = gameUrl(post.previewUrl, post.game);
  append(item, 'p', [post.gameName, post.topic, post.author].filter(Boolean).join(' · '));
  if (preview) {
    const image = append(item, 'img');
    image.src = preview;
    image.alt = 'Post preview';
    image.loading = 'lazy';
  }
  append(item, 'p', post.text);
  if (link) append(item, 'a', `Open in ${post.gameName}`).href = link;
}

async function load(reset) {
  active?.abort();
  const controller = new AbortController();
  active = controller;
  more.hidden = true;
  if (reset) {
    feed.replaceChildren();
    next = undefined;
  }
  status.textContent = 'Loading posts…';
  const query = new URLSearchParams();
  for (const [key, value] of new FormData(form)) {
    if (value.trim()) query.set(key, value.trim().toLowerCase());
  }
  if (next) query.set('before', next);
  try {
    const response = await fetch(`${endpoint}?${query}`, { signal: controller.signal });
    if (!response.ok) throw new Error('Feed request failed');
    const page = await response.json();
    if (active !== controller) return;
    page.posts.forEach(card);
    next = page.next;
    more.hidden = !next;
    status.textContent = feed.childElementCount ? '' : 'No posts here yet.';
  } catch {
    if (!controller.signal.aborted) {
      status.textContent = 'Couldn’t load posts. Try again.';
      more.hidden = !next;
    }
  }
}

const url = new URL(location.href);
for (const key of ['game', 'topic'])
  form.elements.namedItem(key).value = url.searchParams.get(key) ?? '';
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void load(true);
});
more.addEventListener('click', () => void load(false));
void load(true);
