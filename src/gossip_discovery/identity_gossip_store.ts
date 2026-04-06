import { create } from 'zustand';
import type { Identity } from '../identity/identity_types';

export type IdentityGossipLink = { source: string; target: string };

export interface IdentityGossipRoomState {
  /** Local participant id for this room (set in initSelf). */
  selfId: string | null;
  aliveStatus: Record<string, boolean>;
  lastSeen: Record<string, number>;
  links: IdentityGossipLink[];
}

interface GossipState {
  rooms: Record<string, IdentityGossipRoomState>;
  initSelf: (roomId: string, identity: Identity) => void;
  recordLinks: (roomId: string, from: string, targets: string[]) => void;
  markAlive: (roomId: string, id: string) => void;
  resetRoom: (roomId: string) => void;
  resetAll: () => void;
}

export const identityGossipStore = create<GossipState>((set) => ({
  rooms: {},

  initSelf: (roomId, identity) =>
    set((state) => {
      const now = Date.now();
      const room = state.rooms[roomId] ?? {
        selfId: null,
        aliveStatus: {},
        lastSeen: {},
        links: [],
      };

      const alreadyAlive = room.aliveStatus[identity.idPublicKey] === true;
      const aliveStatus = alreadyAlive
        ? room.aliveStatus
        : { ...room.aliveStatus, [identity.idPublicKey]: true };

      return {
        rooms: {
          ...state.rooms,
          [roomId]: {
            selfId: identity.idPublicKey,
            aliveStatus,
            lastSeen: {
              ...room.lastSeen,
              [identity.idPublicKey]: now,
            },
            links: room.links,
          },
        },
      };
    }),

  recordLinks: (roomId, from, targets) =>
    set((state) => {
      const room = state.rooms[roomId] ?? {
        selfId: null,
        aliveStatus: {},
        lastSeen: {},
        links: [],
      };
      const existingLinks = room.links;
      const linkSet = new Set<string>();
      existingLinks.forEach((l) =>
        linkSet.add(`${l.source.toString()}:${l.target.toString()}`)
      );

      const newLinksToAdd: IdentityGossipLink[] = [];

      targets.forEach((t) => {
        const forwardLink = `${from}:${t}`;
        if (!linkSet.has(forwardLink)) {
          newLinksToAdd.push({ source: from, target: t });
          linkSet.add(forwardLink);
        }
      });

      if (newLinksToAdd.length === 0) {
        return state;
      }

      return {
        rooms: {
          ...state.rooms,
          [roomId]: {
            ...room,
            links: [...existingLinks, ...newLinksToAdd],
          },
        },
      };
    }),

  markAlive: (roomId, id) =>
    set((state) => {
      const now = Date.now();
      const room = state.rooms[roomId] ?? {
        selfId: null,
        aliveStatus: {},
        lastSeen: {},
        links: [],
      };

      const lastSeen: Record<string, number> = {
        ...room.lastSeen,
        [id]: now,
      };

      const removedPeers: string[] = [];
      for (const peer in lastSeen) {
        if (now - lastSeen[peer] > 20000) {
          delete lastSeen[peer];
          removedPeers.push(peer);
        }
      }

      const prevAlive = room.aliveStatus;
      let aliveStatus = prevAlive;
      let aliveChanged = false;

      for (const peer in prevAlive) {
        if (!(peer in lastSeen)) {
          if (!aliveChanged) aliveStatus = { ...prevAlive };
          aliveChanged = true;
          delete aliveStatus[peer];
        }
      }

      for (const peer in lastSeen) {
        const isAlive = now - lastSeen[peer] <= 10000;
        if (prevAlive[peer] !== isAlive) {
          if (!aliveChanged) aliveStatus = { ...prevAlive };
          aliveChanged = true;
          aliveStatus[peer] = isAlive;
        }
      }

      const prevLinks = room.links;
      const links =
        removedPeers.length > 0
          ? prevLinks.filter(
              (l) =>
                !removedPeers.includes(l.source) &&
                !removedPeers.includes(l.target)
            )
          : prevLinks;

      return {
        rooms: {
          ...state.rooms,
          [roomId]: { ...room, aliveStatus, lastSeen, links },
        },
      };
    }),

  resetRoom: (roomId) =>
    set((state) => ({
      rooms: {
        ...state.rooms,
        [roomId]: {
          selfId: null,
          aliveStatus: {},
          lastSeen: {},
          links: [],
        },
      },
    })),

  resetAll: () => set({ rooms: {} }),
}));

const emptyAliveStatus: Record<string, boolean> = {};
const emptyLinks: IdentityGossipLink[] = [];

export function getIdentityGossipRoomSnapshot(
  roomId: string
): IdentityGossipRoomState {
  return (
    identityGossipStore.getState().rooms[roomId] ?? {
      selfId: null,
      aliveStatus: {},
      lastSeen: {},
      links: [],
    }
  );
}

export function getIdentityGossipSelfId(roomId: string): string | null {
  return getIdentityGossipRoomSnapshot(roomId).selfId;
}

/**
 * Subscribe to gossip graph updates for a single room (vanilla / non-React).
 */
export function subscribeIdentityGossipRoom(
  roomId: string,
  listener: (snapshot: IdentityGossipRoomState) => void
): () => void {
  return identityGossipStore.subscribe((state, prev) => {
    const next = state.rooms[roomId];
    const prevRoom = prev.rooms[roomId];
    if (next === prevRoom) {
      return;
    }
    listener(
      next ?? {
        selfId: null,
        aliveStatus: {},
        lastSeen: {},
        links: [],
      }
    );
  });
}

/** @deprecated Use identityGossipStore — kept for older imports */
export const useGossipStoreAll = identityGossipStore;

export function selectAliveStatus(roomId: string | undefined): Record<string, boolean> {
  if (!roomId) {
    return emptyAliveStatus;
  }
  return (
    identityGossipStore.getState().rooms[roomId]?.aliveStatus ?? emptyAliveStatus
  );
}

export function selectLinks(roomId: string | undefined): IdentityGossipLink[] {
  if (!roomId) {
    return emptyLinks;
  }
  return identityGossipStore.getState().rooms[roomId]?.links ?? emptyLinks;
}
