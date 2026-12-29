import type * as React from 'react';
import type { ReactNode } from 'react';
import { SoundProvider } from './SoundContext.js';

export interface GameShellProps {
  /**
   * Optional top bar — typically `<GameTopbar score={…} />`. Renders
   * above the play area in a fixed-height row.
   */
  topbar?: ReactNode;
  /** Let the game handle the bottom safe-area inset itself. Default: false. */
  handlesBottomInset?: boolean;
  /** The game itself. Sized to fill the remaining viewport. */
  children: ReactNode;
}

/**
 * Brand-consistent layout for a game.
 *
 * Hard guarantees:
 *   - Outer wrapper fills the visible viewport — no body scroll.
 *   - The play area fills whatever's left after the topbar — never larger.
 *   - `overflow: hidden` on the wrapper means a game's internal overflow
 *     can't bleed out and create document-level scroll.
 *
 */
export function GameShell({
  topbar,
  children,
  handlesBottomInset = false,
}: GameShellProps): React.JSX.Element {
  return (
    <SoundProvider>
      <div
        style={{
          position: 'fixed',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg, var(--paper))',
          color: 'var(--ink)',
          overflow: 'hidden',
          boxSizing: 'border-box',
          paddingTop: 'env(safe-area-inset-top, 0px)',
          paddingRight: 'env(safe-area-inset-right, 0px)',
          paddingBottom: handlesBottomInset ? 0 : 'env(safe-area-inset-bottom, 0px)',
          paddingLeft: 'env(safe-area-inset-left, 0px)',
          // Games are touch-first — prevent text selection, long-press menus,
          // and the 300ms tap delay that makes games feel sluggish.
          WebkitUserSelect: 'none',
          userSelect: 'none',
          WebkitTouchCallout: 'none',
          touchAction: 'manipulation',
        }}
      >
        {topbar !== undefined && (
          <div
            style={{
              flexShrink: 0,
              borderBottom: '1px solid var(--line, #e5e5e5)',
              background: 'var(--panel, var(--paper))',
            }}
          >
            {topbar}
          </div>
        )}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            position: 'relative',
            overflow: 'hidden',
          }}
        >
          {children}
        </div>
      </div>
    </SoundProvider>
  );
}
