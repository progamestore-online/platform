import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GameShell } from '../src/GameShell.js';

let renderer: ReactTestRenderer;
let display = false;
let landscape = false;
let ios = false;
const listeners = new Set<() => void>();
beforeEach(() => {
  display = false;
  landscape = false;
  ios = false;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('navigator', {
    get standalone() {
      return ios;
    },
  });
  vi.stubGlobal('document', { title: 'Document game' });
  vi.stubGlobal('window', {
    location: { host: 'game.example:123' },
    matchMedia: (query: string) => ({
      get matches() {
        return query.includes('display-mode') ? display : landscape;
      },
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    }),
  });
});
afterEach(() => {
  act(() => renderer?.unmount());
  listeners.clear();
  vi.unstubAllGlobals();
});
function render(
  props: { gameName?: string; statusBar?: boolean; handlesBottomInset?: boolean } = {},
) {
  act(() => {
    renderer = create(createElement(GameShell, props, 'play'));
  });
}
function update() {
  act(() => {
    for (const listener of listeners) listener();
  });
}
function footer() {
  return renderer.root.findAllByType('footer');
}
function shell() {
  return renderer.root.findAllByType('div')[0]!.props.style;
}
it('shows identity only in installed mode and transfers inset ownership on rotation', () => {
  render({ gameName: 'My game' });
  expect(footer()).toHaveLength(0);
  expect(shell().paddingBottom).toContain('safe-area-inset-bottom');
  display = true;
  update();
  expect(footer()).toHaveLength(1);
  expect(
    footer()[0]!
      .findAllByType('span')
      .map((x) => x.children.join('')),
  ).toEqual(['My game', '·', 'game.example:123']);
  expect(footer()[0]!.props.style.height).toBe('max(16px, env(safe-area-inset-bottom, 0px))');
  expect(shell().paddingBottom).toBe(0);
  landscape = true;
  update();
  expect(footer()).toHaveLength(0);
  expect(shell().paddingBottom).toContain('safe-area-inset-bottom');
});
it('supports iOS standalone and opt-out', () => {
  ios = true;
  render({ statusBar: false });
  expect(footer()).toHaveLength(0);
});
it('uses the title for iOS standalone', () => {
  ios = true;
  render();
  expect(footer()[0]!.findAllByType('span')[0]!.children).toEqual(['Document game']);
});
it('preserves game-owned inset unless explicitly enabled', () => {
  display = true;
  render({ handlesBottomInset: true });
  expect(footer()).toHaveLength(0);
  expect(shell().paddingBottom).toBe(0);
  act(() =>
    renderer.update(
      createElement(GameShell, { handlesBottomInset: true, statusBar: true }, 'play'),
    ),
  );
  expect(footer()).toHaveLength(1);
});
