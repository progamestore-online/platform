import { chromium } from 'playwright';
import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { GameShell } from '../src/GameShell.js';

it('lays out with zero and nonzero insets and the K-pop World override', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let renderer: ReturnType<typeof create>;
  act(() => {
    renderer = create(createElement(GameShell, { topbar: 'bar' }, 'game'));
  });
  const styles = renderer!.root.findAllByType('div').map((node) => node.props.style);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 700 } });
    await page.setContent(
      '<style>:root { --paper: white; --bg: rgb(10, 20, 30); } body { margin: 0; } #root { height: 100%; }</style><div id="root"><div><div>bar</div><div>game</div></div></div>',
    );
    await page.evaluate((styles) => {
      const elements = document.querySelectorAll<HTMLElement>('#root div');
      styles.forEach((style, i) => {
        for (const [key, value] of Object.entries(style)) {
          // Substitute controlled values for the browser's device-provided env() values.
          const simulated =
            typeof value === 'string'
              ? value.replace(
                  /env\(safe-area-inset-(top|right|bottom|left), 0px\)/g,
                  'var(--test-$1, 0px)',
                )
              : value;
          (elements[i]!.style as unknown as Record<string, unknown>)[key] = simulated;
        }
      });
    }, styles);
    const measure = () =>
      page.evaluate(() => {
        const shell = document.querySelector<HTMLElement>('#root > div')!;
        const play = shell.lastElementChild as HTMLElement;
        const rect = shell.getBoundingClientRect();
        const content = play.getBoundingClientRect();
        const css = getComputedStyle(shell);
        return {
          width: rect.width,
          height: rect.height,
          top: content.top,
          bottom: content.bottom,
          padding: [css.paddingTop, css.paddingRight, css.paddingBottom, css.paddingLeft],
          background: css.backgroundColor,
        };
      });
    let result = await measure();
    expect(result).toMatchObject({
      width: 375,
      height: 700,
      bottom: 700,
      padding: ['0px', '0px', '0px', '0px'],
      background: 'rgb(10, 20, 30)',
    });
    await page.addStyleTag({
      content:
        ':root { --test-top: 24px; --test-right: 7px; --test-bottom: 34px; --test-left: 5px; }',
    });
    result = await measure();
    expect(result).toMatchObject({
      width: 375,
      height: 700,
      bottom: 666,
      padding: ['24px', '7px', '34px', '5px'],
      background: 'rgb(10, 20, 30)',
    });
    // K-pop World's existing shell override uses !important padding with no bottom inset.
    await page.addStyleTag({
      content:
        '#root > div:first-child { height: auto !important; width: auto !important; padding: var(--test-top) var(--test-right) 0 var(--test-left) !important; }',
    });
    result = await measure();
    expect(result).toMatchObject({
      width: 375,
      height: 700,
      bottom: 700,
      padding: ['24px', '7px', '0px', '5px'],
    });
  } finally {
    await browser.close();
    act(() => renderer!.unmount());
    vi.unstubAllGlobals();
  }
});
