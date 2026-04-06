import { create } from 'zustand';
import { ExternalIdentityState, Identity } from './identity_types';
import { keyValuePersist } from '../storage_utils/zustand_localforage_storage';


export interface IdPubKeyToTrysteroMap {
  getAllIdentities: () => Identity[];
  getIdentityFromIdPublicKey: (idPublicKey: string) => Identity | undefined;
  getIdentityFromTrysteroId: (trysteroId: string) => Identity | null;
  hasKnownIdentity: (identity: Identity) => boolean;
  addConnection: (identity: Identity, trysteroId: string) => void;
  addIdentity: (identity: Identity) => void;
  deleteConnection: (identity: Identity) => void;
  hasConnection: (identity: Identity) => boolean;
  getTrysteroId: (idPublicKey: string) => string | undefined;
}

export type ExternalIdentityStore = ExternalIdentityState &
  IdPubKeyToTrysteroMap;

export function createExternalIdentityStore(appId: string) {
  return create<ExternalIdentityStore>()(
    keyValuePersist<ExternalIdentityStore>({
      appId,
      namespace: `app_${appId}_external_identity_store`,
      version: 1,
      collections: [
        { stateKey: 'identityByPublicKey', prefix: 'identity' },
        { stateKey: 'idToTrystero', prefix: 'idToTrystero' },
        { stateKey: 'trysteroToId', prefix: 'trysteroToId' },
      ],
    })((set, get) => ({
    identityByPublicKey: {},
    idToTrystero: {},
    trysteroToId: {},
    getAllIdentities: () => Object.values(get().identityByPublicKey),
    getIdentityFromIdPublicKey: (idPublicKey) =>
      get().identityByPublicKey[idPublicKey],
    getIdentityFromTrysteroId: (trysteroId) => {
      const idPublicKey = get().trysteroToId[trysteroId];
      return idPublicKey
        ? (get().identityByPublicKey[idPublicKey] ?? null)
        : null;
    },
    hasKnownIdentity: (identity) =>
      Boolean(get().identityByPublicKey[identity.idPublicKey]),
    addConnection: (identity, trysteroId) =>
      set((state) => ({
        identityByPublicKey: {
          ...state.identityByPublicKey,
          [identity.idPublicKey]: identity,
        },
        idToTrystero: {
          ...state.idToTrystero,
          [identity.idPublicKey]: trysteroId,
        },
        trysteroToId: {
          ...state.trysteroToId,
          [trysteroId]: identity.idPublicKey,
        },
      })),
    addIdentity: (identity) =>
      set((state) => ({
        identityByPublicKey: {
          ...state.identityByPublicKey,
          [identity.idPublicKey]: identity,
        },
      })),
    deleteConnection: (identity) =>
      set((state) => {
        const idPublicKey = identity.idPublicKey;
        const trysteroId = state.idToTrystero[idPublicKey];
        const newIdentityByPublicKey = { ...state.identityByPublicKey };
        delete newIdentityByPublicKey[idPublicKey];
        const newIdToTrystero = { ...state.idToTrystero };
        delete newIdToTrystero[idPublicKey];
        const newTrysteroToId = { ...state.trysteroToId };
        if (trysteroId) {
          delete newTrysteroToId[trysteroId];
        }
        return {
          identityByPublicKey: newIdentityByPublicKey,
          idToTrystero: newIdToTrystero,
          trysteroToId: newTrysteroToId,
        };
      }),
    hasConnection: (identity) =>
      Boolean(get().idToTrystero[identity.idPublicKey]),
    getTrysteroId: (idPublicKey) => get().idToTrystero[idPublicKey],
  }))
  );
}
