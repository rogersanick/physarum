import { describe, expect, it } from 'vitest';
import {
  buildRoomActionKey,
  buildSignatureRequestKey,
  hashPayload,
} from './helpers';

describe('hashPayload', () => {
  it('is deterministic for the same string', () => {
    expect(hashPayload('hello')).toBe(hashPayload('hello'));
  });

  it('differs for different strings', () => {
    expect(hashPayload('a')).not.toBe(hashPayload('b'));
  });
});

describe('buildRoomActionKey', () => {
  it('includes room and action', () => {
    expect(buildRoomActionKey('act', 'room1')).toBe('room1:act');
  });
});

describe('buildSignatureRequestKey', () => {
  it('combines action, initiator, and hashed payload', () => {
    const key = buildSignatureRequestKey('sign', 'pk1', 'payload');
    expect(key.startsWith('sign:pk1:')).toBe(true);
    expect(key.split(':').length).toBe(3);
  });
});
