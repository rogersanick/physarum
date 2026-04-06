import { describe, expect, it } from 'vitest';
import { MessageDedupStore } from './message_dedup_store';

describe('MessageDedupStore', () => {
  it('tracks message ids per room', () => {
    const s = new MessageDedupStore();
    s.addMessageId('r1', 'm1', 't', 'peer');
    expect(s.hasMessageId('r1', 'm1')).toBe(true);
    expect(s.hasMessageId('r2', 'm1')).toBe(false);
  });

  it('resetRoom clears room', () => {
    const s = new MessageDedupStore();
    s.addMessageId('r1', 'm1', 't', 'peer');
    s.resetRoom('r1');
    expect(s.hasMessageId('r1', 'm1')).toBe(false);
  });
});
