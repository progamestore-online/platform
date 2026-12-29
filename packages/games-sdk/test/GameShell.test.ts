import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameShell } from '../src/GameShell.js';

let renderer: ReactTestRenderer;
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

function shell(handlesBottomInset = false) {
  act(() => {
    renderer = create(createElement(GameShell, { handlesBottomInset, topbar: 'bar' }, 'game'));
  });
  return renderer.root.findAllByType('div')[0]!.props.style;
}

describe('GameShell safe area', () => {
  it('fills the viewport and applies each inset once with zero fallbacks', () => {
    const style = shell();
    expect(style).toMatchObject({
      position: 'fixed',
      inset: 0,
      boxSizing: 'border-box',
      paddingTop: 'env(safe-area-inset-top, 0px)',
      paddingRight: 'env(safe-area-inset-right, 0px)',
      paddingBottom: 'env(safe-area-inset-bottom, 0px)',
      paddingLeft: 'env(safe-area-inset-left, 0px)',
      background: 'var(--bg, var(--paper))',
    });
    expect(style.height).toBeUndefined();
    expect(style.width).toBeUndefined();
    const playArea = renderer.root.findAllByType('div')[2]!.props.style;
    expect(playArea.paddingBottom).toBeUndefined();
  });

  it('lets a game handle its own bottom inset', () => {
    const style = shell(true);
    expect(style.paddingBottom).toBe(0);
    expect(style.paddingTop).toBe('env(safe-area-inset-top, 0px)');
  });
});
