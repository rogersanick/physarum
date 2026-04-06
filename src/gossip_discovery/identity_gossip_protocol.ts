import type {
  ActionProgress,
  ActionSender,
  DataPayload,
} from 'trystero';
import type { Identity } from '../identity/identity_types';
import { createExternalIdentityStore } from '../identity/external_identity_store';

type ExternalIdentityStoreHandle = ReturnType<
  typeof createExternalIdentityStore
>;
import {
  getIdentityGossipRoomSnapshot,
  identityGossipStore,
  subscribeIdentityGossipRoom,
  type IdentityGossipLink,
} from './identity_gossip_store';

const SEND_KNOWN_PEERS = 'SND_KN_PR';
const RESPOND_KNOWN_PEERS = 'RSP_KN_PR';

export type KnownPeersPayload = { knownPeers: Identity[] };

export const IDENTITY_GOSSIP_PROTOCOL_TAG = 'physarum.identityGossip' as const;

export type IdentityGossipProtocolOptions = {
  broadcastMinMs?: number;
  broadcastMaxMs?: number;
};

export type IdentityGossipProtocol = {
  readonly _tag: typeof IDENTITY_GOSSIP_PROTOCOL_TAG;
  readonly options: IdentityGossipProtocolOptions;
};

/**
 * Enable the optional identity gossip protocol on {@link Physarum}.
 * Pass the result under `protocols.identityGossip` in the constructor options.
 */
export function identityGossip(
  options?: IdentityGossipProtocolOptions
): IdentityGossipProtocol {
  return {
    _tag: IDENTITY_GOSSIP_PROTOCOL_TAG,
    options: options ?? {},
  };
}

export type IdentityGossipGraph = {
  roomId: string;
  selfId: string | null;
  aliveStatus: Record<string, boolean>;
  lastSeen: Record<string, number>;
  links: readonly IdentityGossipLink[];
  /** Participant id public keys in this room’s gossip view (excludes self when known). */
  peerIds: string[];
  /** Resolved identities for ids we know from the external identity store. */
  identities: Partial<Record<string, Identity>>;
};

export type IdentityGossipHandle = {
  readonly roomId: string;
  getGraph(): IdentityGossipGraph;
  subscribe(listener: () => void): () => void;
  dispose(): void;
};

type GossipModifiedReceiver<T extends DataPayload> = (
  receiver: (
    data: T,
    ctx: {
      trysteroId: string;
      originIdentity: Identity;
      relayIdentity: Identity | null;
    },
    metadata?: unknown
  ) => void
) => void;

type GossipRoomAction<T extends DataPayload> = [
  ActionSender<T>,
  GossipModifiedReceiver<T>,
  ActionProgress,
];

export type IdentityGossipProtocolRoom = {
  makeAction: <T extends DataPayload>(
    actionId: string
  ) => GossipRoomAction<T> | null;
};

export type IdentityGossipInstallContext = {
  roomId: string;
  room: IdentityGossipProtocolRoom;
  currentIdentity: Identity | null;
  identityStore: ExternalIdentityStoreHandle;
  options?: IdentityGossipProtocolOptions;
};

function buildGraph(
  roomId: string,
  identityStore: ExternalIdentityStoreHandle
): IdentityGossipGraph {
  const snap = getIdentityGossipRoomSnapshot(roomId);
  const selfId = snap.selfId;
  const peerIds = Object.keys(snap.aliveStatus).filter((p) => p !== selfId);
  const identities: Partial<Record<string, Identity>> = {};
  for (const id of Object.keys(snap.aliveStatus)) {
    const idn = identityStore.getState().getIdentityFromIdPublicKey(id);
    if (idn) {
      identities[id] = idn;
    }
  }
  return {
    roomId,
    selfId,
    aliveStatus: { ...snap.aliveStatus },
    lastSeen: { ...snap.lastSeen },
    links: [...snap.links],
    peerIds,
    identities,
  };
}

export function installIdentityGossip(
  ctx: IdentityGossipInstallContext
): IdentityGossipHandle {
  const { roomId, room, currentIdentity, identityStore, options = {} } = ctx;

  const broadcastMinMs = options.broadcastMinMs ?? 5000;
  const broadcastMaxMs = options.broadcastMaxMs ?? 9000;

  const addIdentity = (id: Identity) =>
    identityStore.getState().addIdentity(id);
  const getIdentityFromIdPublicKey = (id: string) =>
    identityStore.getState().getIdentityFromIdPublicKey(id);

  const initSelf = (identity: Identity) =>
    identityGossipStore.getState().initSelf(roomId, identity);
  const recordLinks = (from: string, targets: string[]) =>
    identityGossipStore.getState().recordLinks(roomId, from, targets);
  const markAlive = (id: string) =>
    identityGossipStore.getState().markAlive(roomId, id);

  let knownAlivePeersRef: Identity[] = [];

  const knownPeersAction = room.makeAction<KnownPeersPayload>(SEND_KNOWN_PEERS);
  const respondKnownPeersAction = room.makeAction<KnownPeersPayload>(
    RESPOND_KNOWN_PEERS
  );

  if (!knownPeersAction || !respondKnownPeersAction || !currentIdentity) {
    return {
      roomId,
      getGraph: () => buildGraph(roomId, identityStore),
      subscribe: () => () => {},
      dispose: () => {},
    };
  }

  const [sendKnownPeers, receiveKnownPeers] = knownPeersAction;
  const [sendRespondKnownPeers, receiveRespondKnownPeers] =
    respondKnownPeersAction;

  const recomputeKnownAlivePeers = (): Identity[] => {
    const snap = getIdentityGossipRoomSnapshot(roomId);
    return Object.entries(snap.aliveStatus)
      .filter(
        ([peerId, isAlive]) =>
          peerId !== currentIdentity.idPublicKey && isAlive
      )
      .map(([peerId]) => getIdentityFromIdPublicKey(peerId))
      .filter((identity): identity is Identity => identity !== undefined);
  };

  initSelf(currentIdentity);
  knownAlivePeersRef = recomputeKnownAlivePeers();

  const processIncoming = (
    { knownPeers: peerKnownPeers }: KnownPeersPayload,
    {
      originIdentity,
      relayIdentity,
    }: {
      originIdentity: Identity;
      relayIdentity: Identity | null;
    },
    respond: boolean
  ) => {
    peerKnownPeers.forEach((identity) => addIdentity(identity));
    const messageSender = relayIdentity ?? originIdentity;
    markAlive(messageSender.idPublicKey);
    recordLinks(
      messageSender.idPublicKey,
      peerKnownPeers.map((identity) => identity.idPublicKey)
    );
    if (respond) {
      sendRespondKnownPeers({ knownPeers: knownAlivePeersRef });
    }
  };

  receiveKnownPeers((payload, { originIdentity, relayIdentity }) => {
    processIncoming(payload, { originIdentity, relayIdentity }, true);
  });

  receiveRespondKnownPeers((payload, { originIdentity, relayIdentity }) => {
    processIncoming(payload, { originIdentity, relayIdentity }, false);
  });

  sendKnownPeers({ knownPeers: knownAlivePeersRef });

  const getRandomInterval = () =>
    Math.floor(
      Math.random() * (broadcastMaxMs - broadcastMinMs + 1)
    ) + broadcastMinMs;

  let timeoutId: ReturnType<typeof setTimeout>;
  const scheduleBroadcast = () => {
    timeoutId = setTimeout(() => {
      knownAlivePeersRef = recomputeKnownAlivePeers();
      sendKnownPeers({ knownPeers: knownAlivePeersRef });
      scheduleBroadcast();
    }, getRandomInterval());
  };
  scheduleBroadcast();

  const heartbeatId = setInterval(() => {
    markAlive(currentIdentity.idPublicKey);
  }, 1000);

  const syncSelfLinks = () => {
    knownAlivePeersRef = recomputeKnownAlivePeers();
    recordLinks(
      currentIdentity.idPublicKey,
      knownAlivePeersRef.map((p) => p.idPublicKey)
    );
  };
  syncSelfLinks();

  const unsubRoom = subscribeIdentityGossipRoom(roomId, () => {
    knownAlivePeersRef = recomputeKnownAlivePeers();
    syncSelfLinks();
  });

  let disposed = false;
  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    clearTimeout(timeoutId);
    clearInterval(heartbeatId);
    unsubRoom();
    identityGossipStore.getState().resetRoom(roomId);
  };

  return {
    roomId,
    getGraph: () => buildGraph(roomId, identityStore),
    subscribe: (listener: () => void) =>
      subscribeIdentityGossipRoom(roomId, () => {
        listener();
      }),
    dispose,
  };
}
