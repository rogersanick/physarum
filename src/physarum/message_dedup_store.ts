import { nanoid } from 'nanoid';

export interface MessageRecord {
  id: string;
  type: string;
  peerPublicKey: string;
  expiresAt: number;
}

const MESSAGE_TTL_MS = 30 * 1000;

export function generateRandomMessageId(): string {
  return nanoid();
}

function pruneExpiredMessages(
  messages: Map<string, MessageRecord>,
  now: number
): { messages: Map<string, MessageRecord>; changed: boolean } {
  let changed = false;
  const pruned = new Map<string, MessageRecord>();
  for (const [key, record] of messages) {
    if (record.expiresAt > now) {
      pruned.set(key, record);
    } else {
      changed = true;
    }
  }
  return changed ? { messages: pruned, changed } : { messages, changed: false };
}

/** In-memory per-room message id deduplication (short TTL). */
export class MessageDedupStore {
  private readonly rooms = new Map<string, Map<string, MessageRecord>>();

  addMessageId(
    roomId: string,
    messageId: string,
    messageType: string,
    peerPublicKey: string
  ): void {
    const now = Date.now();
    const room = this.rooms.get(roomId) ?? new Map<string, MessageRecord>();
    const { messages: prunedMessages } = pruneExpiredMessages(room, now);
    const newMessages = new Map(prunedMessages);
    newMessages.set(messageId, {
      id: messageId,
      type: messageType,
      peerPublicKey,
      expiresAt: now + MESSAGE_TTL_MS,
    });
    this.rooms.set(roomId, newMessages);
  }

  hasMessageId(roomId: string, messageId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) {
      return false;
    }
    const now = Date.now();
    const { messages: prunedMessages, changed } = pruneExpiredMessages(
      room,
      now
    );
    if (changed) {
      this.rooms.set(roomId, prunedMessages);
    }
    return prunedMessages.has(messageId);
  }

  getMessages(roomId: string): MessageRecord[] {
    const room = this.rooms.get(roomId);
    if (!room) {
      return [];
    }
    const now = Date.now();
    const { messages: prunedMessages, changed } = pruneExpiredMessages(
      room,
      now
    );
    if (changed) {
      this.rooms.set(roomId, prunedMessages);
    }
    return Array.from(prunedMessages.values());
  }

  resetRoom(roomId: string): void {
    this.rooms.set(roomId, new Map());
  }

  resetAll(): void {
    this.rooms.clear();
  }
}
