import { describe, expect, it, vi } from 'vitest';
import type { Room } from 'trystero';
import type { Identity } from '../identity_types';
import { Physarum } from '../physarum';

function minimalRoom(): Room {
  return {
    makeAction: vi.fn(() => {
      const send = vi.fn().mockResolvedValue(undefined);
      const receive = vi.fn();
      const progress = vi.fn();
      return [send, receive, progress];
    }),
    getPeers: () => ({}),
    onPeerJoin: (_fn: (id: string) => void) => {},
    onPeerLeave: (_fn: (id: string) => void) => {},
    leave: vi.fn().mockResolvedValue(undefined),
    ping: vi.fn(),
    addStream: vi.fn(),
    removeStream: vi.fn(),
    addTrack: vi.fn(),
    removeTrack: vi.fn(),
    replaceTrack: vi.fn(),
    onPeerStream: vi.fn(),
    onPeerTrack: vi.fn(),
  } as unknown as Room;
}

describe('Physarum', () => {
  const identity: Identity = { idPublicKey: 'local-pk', name: 'me' };

  it('joinRoom returns null without currentIdentity', () => {
    const p = new Physarum({
      appId: 'test-app',
      turnConfig: [],
      getPublicIdentity: () => identity,
      currentIdentity: null,
      sign: async () => 'sig',
      verify: () => true,
      joinRoom: () => minimalRoom(),
    });
    expect(p.joinRoom('room-a')).toBeNull();
  });

  it('joinRoom adds room after microtask when identity present', async () => {
    const room = minimalRoom();
    const p = new Physarum({
      appId: 'test-app',
      turnConfig: [],
      getPublicIdentity: () => identity,
      currentIdentity: identity,
      sign: async () => 'sig',
      verify: () => true,
      joinRoom: () => room,
    });
    const r = p.joinRoom('room-b');
    expect(r).toBe(room);
    await new Promise<void>((resolve) => queueMicrotask(() => resolve()));
    expect(p.getRoom('room-b')).toBe(room);
  });

  it('leaveRoom removes room', async () => {
    const room = minimalRoom();
    const p = new Physarum({
      appId: 'test-app',
      turnConfig: [],
      getPublicIdentity: () => identity,
      currentIdentity: identity,
      sign: async () => 'sig',
      verify: () => true,
      joinRoom: () => room,
    });
    p.joinRoom('room-c');
    await new Promise<void>((resolve) => queueMicrotask(() => resolve()));
    p.leaveRoom('room-c');
    expect(p.getRoom('room-c')).toBeUndefined();
  });
});
