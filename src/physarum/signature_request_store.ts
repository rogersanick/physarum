import { create } from 'zustand';
import { DEFAULT_APP_ID } from '../app_id';
import { keyValuePersist } from '../zustand_localforage_storage';

export type SignatureResponseStatus = 'ok' | 'error' | 'timeout';

export type SignatureResponsePayload = {
  target: string;
  status: SignatureResponseStatus;
  signature?: string;
  error?: string;
  requestKey?: string;
};

export type SignatureRequestRecord<R extends SignatureResponsePayload> = {
  targets: string[];
  responseRecord: Record<string, R | null>;
  timeoutRecord: Record<string, R | null>;
  createdAt: number;
};

export type SignatureRequestStoreState = {
  requests: Record<
    string,
    Record<string, SignatureRequestRecord<SignatureResponsePayload>>
  >;
  setRequest: (
    roomActionKey: string,
    requestKey: string,
    record: SignatureRequestRecord<SignatureResponsePayload>
  ) => void;
  updateResponse: (
    roomActionKey: string,
    requestKey: string,
    target: string,
    response: SignatureResponsePayload
  ) => void;
  updateTimeout: (
    roomActionKey: string,
    requestKey: string,
    target: string,
    response: SignatureResponsePayload
  ) => void;
  clearRequest: (roomActionKey: string, requestKey: string) => void;
  getRequest: (
    roomActionKey: string,
    requestKey: string
  ) => SignatureRequestRecord<SignatureResponsePayload> | undefined;
  getRoomActionRequests: (
    roomActionKey: string
  ) => Record<string, SignatureRequestRecord<SignatureResponsePayload>> | undefined;
};

/** `appId` must match Trystero `joinRoom` config `appId` and `Physarum` when used together. */
export function createSignatureRequestStore(appId: string) {
  return create<SignatureRequestStoreState>()(
    keyValuePersist<SignatureRequestStoreState>({
      appId,
      namespace: 'signature_request_store',
      version: 1,
      collections: [{ stateKey: 'requests', prefix: 'sigreq' }],
    })((set, get) => ({
    requests: {},
    setRequest: (roomActionKey, requestKey, record) =>
      set((state) => ({
        requests: {
          ...state.requests,
          [roomActionKey]: {
            ...(state.requests[roomActionKey] ?? {}),
            [requestKey]: record,
          },
        },
      })),
    updateResponse: (roomActionKey, requestKey, target, response) =>
      set((state) => {
        const roomRequests = state.requests[roomActionKey];
        const request = roomRequests?.[requestKey];
        if (!request) {
          return state;
        }
        return {
          requests: {
            ...state.requests,
            [roomActionKey]: {
              ...roomRequests,
              [requestKey]: {
                ...request,
                responseRecord: {
                  ...request.responseRecord,
                  [target]: response,
                },
              },
            },
          },
        };
      }),
    updateTimeout: (roomActionKey, requestKey, target, response) =>
      set((state) => {
        const roomRequests = state.requests[roomActionKey];
        const request = roomRequests?.[requestKey];
        if (!request) {
          return state;
        }
        return {
          requests: {
            ...state.requests,
            [roomActionKey]: {
              ...roomRequests,
              [requestKey]: {
                ...request,
                timeoutRecord: {
                  ...request.timeoutRecord,
                  [target]: response,
                },
              },
            },
          },
        };
      }),
    clearRequest: (roomActionKey, requestKey) =>
      set((state) => {
        const roomRequests = state.requests[roomActionKey];
        if (!roomRequests || !roomRequests[requestKey]) {
          return state;
        }
        const { [requestKey]: _, ...rest } = roomRequests;
        return {
          requests: {
            ...state.requests,
            [roomActionKey]: rest,
          },
        };
      }),
    getRequest: (roomActionKey, requestKey) =>
      get().requests[roomActionKey]?.[requestKey],
    getRoomActionRequests: (roomActionKey) => get().requests[roomActionKey],
  }))
  );
}

export const signatureRequestStore =
  createSignatureRequestStore(DEFAULT_APP_ID);
