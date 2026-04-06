import type {
  SignatureRequestRecord,
  SignatureResponsePayload,
} from './signature_request_store';

export function buildRoomActionKey(actionId: string, roomId?: string): string {
  return `${roomId ?? 'no-room'}:${actionId}`;
}

const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;

export function hashPayload(payload: string): string {
  const bytes = new TextEncoder().encode(payload);
  let hash = FNV_OFFSET_BASIS_32;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, FNV_PRIME_32);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function buildSignatureRequestKey(
  actionId: string,
  initiatorId: string,
  payloadToSign: string
): string {
  return `${actionId}:${initiatorId}:${hashPayload(payloadToSign)}`;
}

export function buildSignatureRequestId(
  roomActionKey: string,
  requestKey: string
): string {
  return `${roomActionKey}:${requestKey}`;
}

export function buildCombinedResponseRecord(
  record: SignatureRequestRecord<SignatureResponsePayload>
): Record<string, SignatureResponsePayload | null> {
  const combined: Record<string, SignatureResponsePayload | null> = {};
  const allTargets = new Set([
    ...Object.keys(record.responseRecord),
    ...Object.keys(record.timeoutRecord),
  ]);
  allTargets.forEach((target) => {
    combined[target] =
      record.responseRecord[target] ?? record.timeoutRecord[target] ?? null;
  });
  return combined;
}

export const DEFAULT_SIGNATURE_REQUEST_TIMEOUT_MS = 3000;
export const DEFAULT_SIGNATURE_REQUEST_MAX_ATTEMPTS = 3;
export const DEFAULT_SIGNATURE_REQUEST_RETRY_DELAY_MS = 1500;
