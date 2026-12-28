const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const script = fs.readFileSync(path.join(__dirname, 'theme.js'), 'utf8');
function init(stored, prefersDark) {
  const data = {};
  const button = {
    dataset: {},
    addEventListener: (_, fn) => {
      button.click = fn;
    },
  };
  const storage = {
    value: stored,
    getItem: (key) => {
      assert.equal(key, 'stores-theme');
      return storage.value;
    },
    setItem: (key, value) => {
      assert.equal(key, 'stores-theme');
      storage.value = value;
    },
  };
  const document = {
    documentElement: { dataset: data },
    querySelectorAll: () => [],
    getElementById: () => button,
    querySelector: () => null,
  };
  vm.runInNewContext(script, {
    document,
    localStorage: storage,
    window: { matchMedia: () => ({ matches: prefersDark }) },
  });
  return { data, button, storage };
}
test('theme honors saved choice and toggles persistently', () => {
  const view = init('light', true);
  assert.equal(view.data.theme, 'light');
  view.button.click();
  assert.equal(view.data.theme, 'dark');
  assert.equal(view.storage.value, 'dark');
  view.button.click();
  assert.equal(view.data.theme, 'light');
  assert.equal(view.storage.value, 'light');
});
test('theme uses system preference when no choice is stored', () => {
  assert.equal(init(null, true).data.theme, 'dark');
  assert.equal(init(null, false).data.theme, 'light');
});
