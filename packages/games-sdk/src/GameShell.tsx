import type * as React from 'react';
import { type ReactNode, useEffect, useState } from 'react';
import { SoundProvider } from './SoundContext.js';

export interface GameShellProps {
  /**
   * Optional top bar — typically `<GameTopbar score={…} />`. Renders
   * above the play area in a fixed-height row.
   */
  topbar?: ReactNode;
  /** Let the game handle the bottom safe-area inset itself. Default: false. */
  handlesBottomInset?: boolean;
  /** Display name in the installed-app footer; defaults to the document title. */
  gameName?: string;
  /** Show the installed-app footer. Defaults to false when handlesBottomInset is true. */
  statusBar?: boolean;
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
  gameName,
  statusBar = !handlesBottomInset,
}: GameShellProps): React.JSX.Element {
  const [installed, setInstalled] = useState(false);
  const [touchLandscape, setTouchLandscape] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const display = window.matchMedia?.('(display-mode: standalone)');
    const landscape = window.matchMedia?.('(orientation: landscape) and (pointer: coarse)');
    const update = () => {
      setInstalled(
        Boolean(display?.matches || (navigator as Navigator & { standalone?: boolean }).standalone),
      );
      setTouchLandscape(Boolean(landscape?.matches));
    };
    update();
    display?.addEventListener?.('change', update);
    landscape?.addEventListener?.('change', update);
    return () => {
      display?.removeEventListener?.('change', update);
      landscape?.removeEventListener?.('change', update);
    };
  }, []);
  const showStatus = statusBar && installed && !touchLandscape;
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
          paddingBottom: showStatus || handlesBottomInset ? 0 : 'env(safe-area-inset-bottom, 0px)',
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
        {showStatus && <GameStatusBar gameName={gameName} />}
      </div>
    </SoundProvider>
  );
}

/** Installed-app identity strip. Render inside a shell that reserves its height. */
function GameStatusBar({ gameName }: { gameName: string | undefined }): React.JSX.Element {
  const name = gameName || (typeof document === 'undefined' ? '' : document.title);
  const host = typeof window === 'undefined' ? '' : window.location.host;
  const textStyle: React.CSSProperties = {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  };
  return (
    <footer
      data-pgs-status-bar=""
      style={{
        boxSizing: 'border-box',
        flexShrink: 0,
        height: 'max(16px, env(safe-area-inset-bottom, 0px))',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        gap: 4,
        overflow: 'hidden',
        borderTop: '1px solid var(--line, #e5e5e5)',
        background: 'var(--panel, var(--paper))',
        color: 'var(--muted, #666)',
        fontSize: 10,
        lineHeight: '15px',
      }}
    >
      {name && (
        <>
          <span style={{ ...textStyle, color: 'var(--ink)', fontWeight: 600 }}>{name}</span>
          <span aria-hidden="true">&middot;</span>
        </>
      )}
      <span style={textStyle}>{host}</span>
    </footer>
  );
}
