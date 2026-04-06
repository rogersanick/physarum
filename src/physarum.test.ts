import { describe, expect, it, vi } from 'vitest';
import type { Room } from 'trystero';
import { Physarum } from './physarum';
import { Identity } from './identity/identity_types';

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
    onPeerLeave: vi.fn((_fn: (id: string) => void) => {}),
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

  it('joinRoom registers room when identity present', () => {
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
    expect(r?.inner).toBe(room);
    expect(p.getRoom('room-b')).toBe(r);
  });

  it('joinRoom is idempotent for the same room id', () => {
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
    const a = p.joinRoom('room-d');
    const b = p.joinRoom('room-d');
    expect(a).toBe(b);
  });

  it('PhysarumRoom.leave removes room', async () => {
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
    const r = p.joinRoom('room-c');
    expect(r).toBeDefined();
    await r!.leave();
    expect(p.getRoom('room-c')).toBeUndefined();
  });

  it('developer onPeerLeave does not replace Trystero listener (chains user callback)', () => {
    const inner = minimalRoom();
    const userLeave = vi.fn();
    const p = new Physarum({
      appId: 'test-app',
      turnConfig: [],
      getPublicIdentity: () => identity,
      currentIdentity: identity,
      sign: async () => 'sig',
      verify: () => true,
      joinRoom: () => inner,
    });
    const r = p.joinRoom('room-chain');
    expect(inner.onPeerLeave).toHaveBeenCalledTimes(1);
    const [physarumHandler] = vi.mocked(inner.onPeerLeave).mock.calls[0];
    r!.onPeerLeave(userLeave);
    expect(inner.onPeerLeave).toHaveBeenCalledTimes(1);
    physarumHandler('peer-1');
    expect(userLeave).toHaveBeenCalledWith('peer-1');
  });
});
