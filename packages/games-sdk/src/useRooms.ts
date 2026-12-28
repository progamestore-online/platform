import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * The shape of a message handled by a room. Games narrow this with their
 * own message types via the generic parameter:
 *
 *   type ChessMsg = { type: 'move'; uci: string } | { type: 'state'; fen: string };
 *   const room = useRooms<ChessMsg>({ ... });
 *
 * The only contract is `type: string` — payload fields are entirely up to
 * the game. Discriminated unions across `type` are the recommended shape.
 */
export type RoomMessage = { type: string };

export type RoomStatus = 'idle' | 'connecting' | 'connected' | 'closed' | 'error';

export interface UseRoomsOptions<TServer extends RoomMessage> {
  /**
   * A namespace identifying the game. Today this is mostly a label for
   * the URL; the multiplayer Worker is per-game so a single Worker only
   * serves one `gameId`. Reserved as a hook input so games written
   * against this API don't break if the platform ever moves to a shared
   * rooms Worker that namespaces by game.
   */
  gameId: string;

  /**
   * The room to connect to. `null` keeps the hook idle — useful before
   * the user has either created a new room or joined an existing one.
   */
  roomId: string | null;

  /**
   * Base URL of the multiplayer Worker. Defaults to same-origin, which
   * is the layout the templates ship: one Worker serves the static SPA
   * AND owns the WebSocket route. Override only if you split the two.
   */
  baseUrl?: string;

  /**
   * Called for every JSON-parsed message received from the room.
   * Use the `TServer` type parameter to narrow.
   */
  onMessage?: (msg: TServer) => void;

  /**
   * Called on transitions of the connection status. Useful for UI
   * (showing a "reconnecting…" badge, disabling Send while not
   * connected, etc.).
   */
  onStatusChange?: (status: RoomStatus) => void;
}

export interface UseRoomsResult<TClient extends RoomMessage> {
  /** Current connection status. */
  status: RoomStatus;

  /** Whether a reconnect is pending or in progress. */
  reconnecting: boolean;
  /** Number of reconnect attempts since the last successful connection. */
  reconnectAttempt: number;
  /** Retry a closed connection manually. */
  retry: () => void;

  /**
   * Send a message to the room. JSON-encoded and pushed to the server.
   * Messages sent while the socket isn't open are dropped — the hook
   * does not queue. Most game protocols are stateful enough that
   * silent retries on a stale connection cause more bugs than they fix.
   */
  send: (msg: TClient) => void;

  /**
   * POST `/api/rooms/new` against the Worker and return the new room id.
   * Throws on non-2xx. The hook does not auto-connect to the returned
   * id — call sites should navigate / set state and let the hook
   * pick up the new `roomId` prop.
   */
  create: () => Promise<string>;
}

/**
 * Connect to a server-authoritative multiplayer room.
 *
 * The platform's multiplayer model is "WebSocket to a Durable Object owned
 * by the game's own Worker". This hook handles the connection lifecycle
 * (open / message / close) and the `POST /api/rooms/new` call to mint
 * room ids. Per-game protocol — what messages mean, what state looks like,
 * how moves get validated — lives in the game's Worker code, not here.
 *
 * Why this is a Pro-only API: the Worker + DO + per-GB-second billing
 * pricing model means hosting rooms isn't free for the platform.
 */
export function useRooms<
  TServer extends RoomMessage = RoomMessage,
  TClient extends RoomMessage = RoomMessage,
>(opts: UseRoomsOptions<TServer>): UseRoomsResult<TClient> {
  const { gameId, roomId, baseUrl, onMessage, onStatusChange } = opts;
  const [status, setStatus] = useState<RoomStatus>('idle');
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const retryRef = useRef<() => void>(() => {});
  const wsRef = useRef<WebSocket | null>(null);
  // Refs so the connect-effect doesn't re-fire when these change.
  const onMessageRef = useRef(onMessage);
  const onStatusChangeRef = useRef(onStatusChange);
  onMessageRef.current = onMessage;
  onStatusChangeRef.current = onStatusChange;

  const setStatusAndNotify = useCallback((s: RoomStatus) => {
    setStatus(s);
    onStatusChangeRef.current?.(s);
  }, []);

  // (Re)connect when roomId changes.
  useEffect(() => {
    if (roomId === null) {
      setReconnecting(false);
      setReconnectAttempt(0);
      setStatusAndNotify('idle');
      return;
    }

    const base = baseUrl ?? (typeof window !== 'undefined' ? window.location.origin : '');
    const wsUrl =
      base.replace(/^http/, 'ws').replace(/\/$/, '') +
      `/api/rooms/${encodeURIComponent(roomId)}/ws`;
    let active = true;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const maxAttempts = 8;

    const clearTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const connect = () => {
      if (!active) return;
      clearTimer();
      setStatusAndNotify('connecting');
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      const current = () => active && wsRef.current === ws;
      ws.addEventListener('open', () => {
        if (!current()) return;
        attempt = 0;
        setReconnectAttempt(0);
        setReconnecting(false);
        setStatusAndNotify('connected');
      });
      ws.addEventListener('message', (e) => {
        if (!current()) return;
        let parsed: TServer;
        try {
          parsed = JSON.parse(e.data) as TServer;
        } catch {
          return;
        }
        onMessageRef.current?.(parsed);
      });
      ws.addEventListener('close', () => {
        if (!current()) return;
        wsRef.current = null;
        if (attempt >= maxAttempts) {
          setReconnecting(false);
          setStatusAndNotify('closed');
          return;
        }
        attempt += 1;
        setReconnectAttempt(attempt);
        setReconnecting(true);
        setStatusAndNotify('closed');
        const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1));
        timer = setTimeout(connect, Math.min(30_000, delay + Math.random() * 250));
      });
      ws.addEventListener('error', () => {
        if (current()) setStatusAndNotify('error');
      });
    };
    const retry = () => {
      if (!active || wsRef.current) return;
      attempt = 0;
      setReconnectAttempt(0);
      setReconnecting(true);
      connect();
    };
    const wake = () => {
      if (
        timer !== undefined &&
        (typeof document === 'undefined' || document.visibilityState === 'visible')
      ) {
        connect();
      }
    };
    retryRef.current = retry;
    if (typeof window !== 'undefined') window.addEventListener('online', wake);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', wake);
    setReconnecting(false);
    setReconnectAttempt(0);
    connect();

    return () => {
      active = false;
      clearTimer();
      retryRef.current = () => {};
      if (typeof window !== 'undefined') window.removeEventListener('online', wake);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', wake);
      const ws = wsRef.current;
      wsRef.current = null;
      try {
        ws?.close(1000);
      } catch {
        // The socket may already be closed.
      }
    };
    // gameId is intentionally not in deps — the URL doesn't reference
    // it today (per-game Worker = the gameId is implicit in the
    // baseUrl). If/when the platform switches to a shared rooms Worker
    // that namespaces by gameId in the path, add gameId to deps then.
  }, [roomId, baseUrl, setStatusAndNotify]);

  const send = useCallback((msg: TClient) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(msg));
  }, []);

  const create = useCallback(async (): Promise<string> => {
    const base = baseUrl ?? (typeof window !== 'undefined' ? window.location.origin : '');
    const res = await fetch(`${base.replace(/\/$/, '')}/api/rooms/new`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw new Error(`POST /api/rooms/new → ${res.status}`);
    }
    const data = (await res.json()) as { roomId?: string; id?: string };
    // Tolerate either { roomId } or { id } from the Worker — the docs
    // settle on `roomId`, but some early templates returned `id`.
    const id = data.roomId ?? data.id;
    if (!id || typeof id !== 'string') {
      throw new Error('Worker returned no roomId');
    }
    return id;
  }, [baseUrl]);

  const retry = useCallback(() => retryRef.current(), []);

  return { status, reconnecting, reconnectAttempt, retry, send, create };
}
