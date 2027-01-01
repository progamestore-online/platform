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

// Keep in sync with the SDK's communityPostUrl; route shape is not an eligibility check.
function communityPostUrl(post) {
  const key = post.game === 'canvas-club' ? 'drawing' : post.game === 'influenca' ? 'post' : null;
  if (!key || !/^[A-Za-z0-9_-]{1,80}$/.test(post.sourceId)) return null;
  if (
    post.game === 'canvas-club' &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(post.sourceId)
  )
    return null;
  try {
    const url = new URL(post.url);
    if (
      url.origin !== `https://${post.game}.progamestore.online` ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.hash ||
      [...url.searchParams].length !== 1 ||
      url.searchParams.get(key) !== post.sourceId
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

function card(post) {
  const item = append(feed, 'article');
  const link = communityPostUrl(post);
  const preview = gameUrl(post.previewUrl, post.game);
  append(item, 'p', [post.gameName, post.topic, post.author].filter(Boolean).join(' · '));
  const content = link ? append(item, 'a') : item;
  if (link) content.href = link;
  if (preview) {
    const image = append(content, 'img');
    image.src = preview;
    image.alt = 'Post preview';
    image.loading = 'lazy';
  }
  append(content, 'p', post.text);
  if (link) append(content, 'span', `Open in ${post.gameName}`);
  else append(item, 'p', 'Exact post link unavailable');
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
