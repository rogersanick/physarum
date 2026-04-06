import type { Identity } from './identity_types';

export function recordSender(
  params: { identity: Identity },
  trysteroId: string,
  addConnection: (identity: Identity, trysteroId: string) => void,
  currentIdentity: Identity | null
): void {
  if (!currentIdentity) {
    return;
  }
  addConnection(params.identity, trysteroId);
}

export function isIdentity(value: unknown): value is Identity {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Partial<Identity>;
  return (
    typeof candidate.idPublicKey === 'string' &&
    (typeof candidate.name === 'string' || candidate.name === null)
  );
}

export function extractIdentity(value: unknown): Identity {
  if (!value || typeof value !== 'object') {
    throw new Error('Missing handshake identity payload.');
  }
  const candidate = (value as { identity?: unknown }).identity;
  if (!isIdentity(candidate)) {
    throw new Error('Invalid handshake identity payload.');
  }
  return candidate;
}
