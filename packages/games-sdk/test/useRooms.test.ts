import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type UseRoomsResult, useRooms } from '../src/useRooms.js';

class FakeSocket extends EventTarget {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  constructor(_url: string) {
    super();
    FakeSocket.instances.push(this);
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  send() {}
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  drop(code = 1006) {
    this.readyState = 3;
    const event = new Event('close');
    Object.defineProperty(event, 'code', { value: code });
    this.dispatchEvent(event);
  }
}
let result: UseRoomsResult<{ type: string }>;
function Component({ roomId = 'room' }: { roomId?: string | null }) {
  result = useRooms({ gameId: 'test', roomId });
  return null;
}
let renderer: ReactTestRenderer;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  FakeSocket.instances = [];
  act(() => {
    renderer = create(createElement(Component));
  });
});
afterEach(() => {
  act(() => renderer.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe('useRooms reconnect', () => {
  it('reconnects after a drop and resets on open', () => {
    act(() => FakeSocket.instances[0].open());
    act(() => FakeSocket.instances[0].drop());
    expect(result.reconnecting).toBe(true);
    expect(result.reconnectAttempt).toBe(1);
    act(() => vi.advanceTimersByTime(1000));
    expect(FakeSocket.instances).toHaveLength(2);
    act(() => FakeSocket.instances[1].open());
    expect(result.status).toBe('connected');
    expect(result.reconnecting).toBe(false);
    expect(result.reconnectAttempt).toBe(0);
  });
  it('cancels a pending retry when unmounted or the room changes', () => {
    act(() => FakeSocket.instances[0].drop());
    act(() => renderer.update(createElement(Component, { roomId: null })));
    act(() => vi.advanceTimersByTime(60000));
    expect(FakeSocket.instances).toHaveLength(1);
    act(() => renderer.update(createElement(Component)));
    act(() => FakeSocket.instances[1].drop());
    act(() => renderer.unmount());
    act(() => vi.advanceTimersByTime(60000));
    expect(FakeSocket.instances).toHaveLength(2);
  });
  it('backs off exponentially and stops at its limit', () => {
    for (let i = 0; i < 8; i++) {
      act(() => FakeSocket.instances[i].drop());
      const delay = Math.min(30000, 1000 * 2 ** i);
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(FakeSocket.instances).toHaveLength(i + 1);
      act(() => vi.advanceTimersByTime(1));
      expect(FakeSocket.instances).toHaveLength(i + 2);
    }
    act(() => FakeSocket.instances[8].drop());
    act(() => vi.advanceTimersByTime(60000));
    expect(FakeSocket.instances).toHaveLength(9);
    expect(result.status).toBe('closed');
    expect(result.reconnecting).toBe(false);
  });
});
