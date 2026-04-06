import {
  type ActionProgress,
  type ActionSender,
  type DataPayload,
  joinRoom as defaultJoinRoom,
  type JoinRoom,
  type JoinRoomConfig,
  type Room,
  type TurnServerConfig,
} from 'trystero';
import type { Identity } from './identity_types';
import {
  useExternalIdentityStore,
  type createExternalIdentityStore,
} from './external_identity_store';
import {
  generateRandomMessageId,
  MessageDedupStore,
} from './physarum/message_dedup_store';
import {
  signatureRequestStore,
  type SignatureResponsePayload,
  type createSignatureRequestStore,
} from './physarum/signature_request_store';
import {
  buildCombinedResponseRecord,
  buildRoomActionKey,
  buildSignatureRequestId,
  buildSignatureRequestKey,
  DEFAULT_SIGNATURE_REQUEST_MAX_ATTEMPTS,
  DEFAULT_SIGNATURE_REQUEST_RETRY_DELAY_MS,
  DEFAULT_SIGNATURE_REQUEST_TIMEOUT_MS,
} from './physarum/helpers';

export type JsonValue =
  | null
  | string
  | number
  | boolean
  | JsonValue[]
  | { [key: string]: JsonValue };

export type { Identity } from './identity_types';
export {
  type SignatureResponsePayload,
  type SignatureResponseStatus,
} from './physarum/signature_request_store';

export enum GlobalMessageType {
  SYNC_IDENTITY = 'sync_id',
  SEND_RESPONSE_IDENTITY = 'snd_rsv_id',
}

export type ModifiedActionReceiver<T extends DataPayload> = (
  receiver: (
    data: T,
    {
      trysteroId,
      originIdentity,
      relayIdentity,
    }: {
      trysteroId: string;
      originIdentity: Identity;
      relayIdentity: Identity | null;
    },
    metadata?: JsonValue
  ) => void
) => void;

export type RoomAction<T extends DataPayload> = [
  ActionSender<T>,
  ModifiedActionReceiver<T>,
  ActionProgress,
];

type EnhancedDataPayload<T extends DataPayload> = {
  messageId: string;
  originIdentity: Identity;
  relayIdentity: Identity | null;
  payload: T;
} & DataPayload;

export type RoomActionContext = {
  trysteroId: string;
  originIdentity: Identity;
  relayIdentity: Identity | null;
};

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

export const alloc = <T>(n: number, f: (index: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => f(i));

function isIdentity(value: unknown): value is Identity {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Partial<Identity>;
  return (
    typeof candidate.idPublicKey === 'string' &&
    (typeof candidate.name === 'string' || candidate.name === null)
  );
}

function extractIdentity(value: unknown): Identity {
  if (!value || typeof value !== 'object') {
    throw new Error('Missing handshake identity payload.');
  }
  const candidate = (value as { identity?: unknown }).identity;
  if (!isIdentity(candidate)) {
    throw new Error('Invalid handshake identity payload.');
  }
  return candidate;
}

export type ExternalIdentityStoreHandle = ReturnType<
  typeof createExternalIdentityStore
>;
export type SignatureRequestStoreHandle = ReturnType<
  typeof createSignatureRequestStore
>;

export interface PhysarumOptions {
  /**
   * Trystero application id — passed to `joinRoom` as `config.appId` and used to namespace persisted stores.
   * If you use a non-default id, pass matching stores from `createExternalIdentityStore(appId)` and
   * `createSignatureRequestStore(appId)` via `identityStore` / `signatureStore`.
   */
  appId: string;
  turnConfig: TurnServerConfig[];
  getPublicIdentity: () => Identity;
  /** When null, `recordSender` and join gating behave like the legacy hooks. */
  currentIdentity: Identity | null;
  sign: (payload: string, roomId?: string) => Promise<string>;
  verify: (
    signature: string,
    payload: string,
    publicKey: string,
    roomId?: string
  ) => boolean;
  /**
   * Override Trystero join (e.g. nostr vs torrent). Defaults to `joinRoom` from `trystero`.
   * The config built by Physarum always includes `appId` from this constructor.
   */
  joinRoom?: JoinRoom<JoinRoomConfig>;
  onError?: (message: string) => void;
  /** Merged into the config passed to `joinRoom` (relayUrls, password, relayRedundancy, …). */
  joinRoomConfigExtra?: Partial<JoinRoomConfig>;
  /**
   * Defaults to the module singleton from `createExternalIdentityStore(DEFAULT_APP_ID)`.
   * When `appId` is not the default, pass `createExternalIdentityStore(appId)` so keys match Trystero.
   */
  identityStore?: ExternalIdentityStoreHandle;
  /**
   * Defaults to the module singleton from `createSignatureRequestStore(DEFAULT_APP_ID)`.
   * When `appId` is not the default, pass `createSignatureRequestStore(appId)`.
   */
  signatureStore?: SignatureRequestStoreHandle;
}

type SignatureRequestContext = {
  pendingTargets: Set<string>;
  attemptTargets: Set<string>;
  attempt: number;
  maxAttempts: number;
  retryDelayMs: number;
  retryTimerId?: ReturnType<typeof setTimeout>;
  resolve: (record: Record<string, SignatureResponsePayload | null>) => void;
  startAttempt: (targets: string[]) => void;
  finalize: () => void;
};

/**
 * Wraps a Trystero room with identity exchange, deduplicated actions, and signature flows.
 */
export class Physarum {
  readonly options: PhysarumOptions;

  readonly appId: string;

  private readonly identityStore: ExternalIdentityStoreHandle;
  private readonly signatureStore: SignatureRequestStoreHandle;

  private readonly rooms = new Map<string, Room>();
  private readonly pendingRooms = new Map<string, Room>();
  private readonly refreshingRooms = new Set<string>();
  private readonly messageDedup = new MessageDedupStore();
  /** Trystero keeps only one `onPeerJoin` listener per room; we fan out to these sets. */
  private readonly peerJoinCallbacks = new Map<
    string,
    Set<(peerId: string) => void>
  >();

  private readonly signatureTimeoutIds = new Map<
    string,
    Record<string, ReturnType<typeof setTimeout>>
  >();
  private readonly signatureRequestResolvers = new Map<
    string,
    (record: Record<string, SignatureResponsePayload | null>) => void
  >();
  private readonly signatureRequestContexts = new Map<
    string,
    SignatureRequestContext
  >();

  private readonly joinImpl: JoinRoom<JoinRoomConfig>;

  constructor(options: PhysarumOptions) {
    this.options = options;
    this.appId = options.appId;
    this.identityStore = options.identityStore ?? useExternalIdentityStore;
    this.signatureStore = options.signatureStore ?? signatureRequestStore;
    this.joinImpl = options.joinRoom ?? defaultJoinRoom;
  }

  private buildJoinConfig(): JoinRoomConfig {
    return {
      appId: this.appId,
      turnConfig: this.options.turnConfig,
      ...this.options.joinRoomConfigExtra,
    };
  }

  private notifyError(message: string): void {
    this.options.onError?.(message);
    console.error(message);
  }

  getRoom(roomId: string): Room | undefined {
    return this.rooms.get(roomId);
  }

  getIdentityForPeer(trysteroId: string): Identity | null {
    return this.identityStore.getState().getIdentityFromTrysteroId(trysteroId);
  }

  registerPeerJoinCallback(
    roomId: string,
    callback: (peerId: string) => void
  ): () => void {
    let set = this.peerJoinCallbacks.get(roomId);
    if (!set) {
      set = new Set();
      this.peerJoinCallbacks.set(roomId, set);
    }
    set.add(callback);
    return () => {
      set!.delete(callback);
    };
  }

  private recordPeerIdentity(identity: Identity, trysteroId: string): void {
    recordSender(
      { identity },
      trysteroId,
      this.identityStore.getState().addConnection,
      this.options.currentIdentity
    );
  }

  /**
   * Broadcast local identity on `SYNC_IDENTITY` to connected peers (use after identity becomes available).
   */
  syncIdentityToPeers(): void {
    if (!this.options.currentIdentity) {
      return;
    }
    const local = this.options.getPublicIdentity();
    for (const room of this.rooms.values()) {
      const [sendIdentitySync] = room.makeAction<{ identity: Identity }>(
        GlobalMessageType.SYNC_IDENTITY
      );
      const peerIds = Object.keys(room.getPeers());
      if (peerIds.length > 0) {
        void sendIdentitySync({ identity: local }, peerIds);
      }
    }
  }

  private attachRoom(roomId: string, room: Room): void {
    room.onPeerJoin((peerId) => {
      const cbs = this.peerJoinCallbacks.get(roomId);
      if (!cbs) {
        return;
      }
      for (const cb of cbs) {
        try {
          cb(peerId);
        } catch (err) {
          console.error('PeerJoin callback failed', err);
        }
      }
    });

    room.onPeerLeave((peerId) => {
      const identity = this.identityStore
        .getState()
        .getIdentityFromTrysteroId(peerId);
      if (identity) {
        this.identityStore.getState().deleteConnection(identity);
      }
    });

    const [sendIdentitySync, receiveIdentitySync] = room.makeAction<{
      identity: Identity;
    }>(GlobalMessageType.SYNC_IDENTITY);

    receiveIdentitySync(({ identity }, trysteroId) => {
      this.recordPeerIdentity(identity, trysteroId);
    });

    if (this.options.currentIdentity) {
      const activePeerIds = Object.keys(room.getPeers());
      if (activePeerIds.length > 0) {
        void sendIdentitySync(
          { identity: this.options.getPublicIdentity() },
          activePeerIds
        );
      }
    }
  }

  joinRoom(roomId: string): Room | null {
    if (!roomId || !this.options.currentIdentity) {
      return null;
    }
    if (this.refreshingRooms.has(roomId)) {
      return null;
    }

    const existingRoom =
      this.rooms.get(roomId) ?? this.pendingRooms.get(roomId);
    if (existingRoom) {
      return existingRoom;
    }

    const room = this.joinImpl(this.buildJoinConfig(), roomId, {
      onPeerHandshake: async (
        peerId,
        sendHandshake,
        receiveHandshake,
        isInitiator
      ) => {
        const localIdentity = this.options.getPublicIdentity();
        let remoteIdentity: Identity;
        if (isInitiator) {
          await sendHandshake({ identity: localIdentity });
          const { data } = await receiveHandshake();
          remoteIdentity = extractIdentity(data);
        } else {
          const { data } = await receiveHandshake();
          remoteIdentity = extractIdentity(data);
          await sendHandshake({ identity: localIdentity });
        }
        this.recordPeerIdentity(remoteIdentity, peerId);
      },
    });

    this.pendingRooms.set(roomId, room);
    queueMicrotask(() => {
      if (this.pendingRooms.get(roomId) !== room) {
        return;
      }
      this.pendingRooms.delete(roomId);
      this.rooms.set(roomId, room);
      this.attachRoom(roomId, room);
    });

    return room;
  }

  leaveRoom(roomId: string): void {
    const room = this.rooms.get(roomId) ?? this.pendingRooms.get(roomId);
    if (!room) {
      return;
    }
    this.pendingRooms.delete(roomId);
    this.rooms.delete(roomId);
    room.leave();
    this.peerJoinCallbacks.delete(roomId);
    this.messageDedup.resetRoom(roomId);
  }

  refreshRoom(roomId: string): void {
    if (this.refreshingRooms.has(roomId)) {
      return;
    }
    this.refreshingRooms.add(roomId);
    this.leaveRoom(roomId);
    setTimeout(() => {
      this.refreshingRooms.delete(roomId);
      this.joinRoom(roomId);
    }, 1000);
  }

  dispose(): void {
    for (const roomId of [...this.rooms.keys()]) {
      this.leaveRoom(roomId);
    }
    this.pendingRooms.clear();
    this.refreshingRooms.clear();
    this.messageDedup.resetAll();

    for (const [, record] of this.signatureTimeoutIds) {
      Object.values(record).forEach(clearTimeout);
    }
    this.signatureTimeoutIds.clear();
    this.signatureRequestResolvers.clear();
    this.signatureRequestContexts.clear();
  }

  createRoomAction<T extends DataPayload>(
    actionId: string,
    roomId: string
  ): RoomAction<T> | null {
    const room = this.rooms.get(roomId);
    if (!room) {
      return null;
    }

    const [sendAction, receiveAction, actionProgress] =
      room.makeAction<EnhancedDataPayload<T>>(actionId);
    const [sendResponseIdentity, receiveResponseIdentity] = room.makeAction<{
      identity: Identity;
    }>(GlobalMessageType.SEND_RESPONSE_IDENTITY);

    receiveResponseIdentity(({ identity }, trysteroId) => {
      recordSender(
        { identity },
        trysteroId,
        this.identityStore.getState().addConnection,
        this.options.currentIdentity
      );
    });

    const proxySendAction: ActionSender<T> = (payload, targetPeers) => {
      const messageId = generateRandomMessageId();
      const payloadWithMessageId = {
        messageId,
        originIdentity: this.options.getPublicIdentity(),
        relayIdentity: null,
        payload,
      } as EnhancedDataPayload<T>;
      const selfId = this.options.getPublicIdentity().idPublicKey;
      this.messageDedup.addMessageId(roomId, messageId, actionId, selfId);
      return sendAction(payloadWithMessageId, targetPeers);
    };

    const proxyReceiveAction: ModifiedActionReceiver<T> = (receiver) => {
      receiveAction(
        async (
          {
            messageId,
            payload,
            originIdentity,
            relayIdentity,
          }: EnhancedDataPayload<T>,
          peerId: string,
          metadata?: JsonValue
        ) => {
          if (
            originIdentity.idPublicKey ===
            this.options.currentIdentity?.idPublicKey
          ) {
            return;
          }
          if (this.messageDedup.hasMessageId(roomId, messageId)) {
            return;
          }
          try {
            const messageSender = relayIdentity ?? originIdentity;
            recordSender(
              { identity: messageSender },
              peerId,
              this.identityStore.getState().addConnection,
              this.options.currentIdentity
            );
            await sendResponseIdentity(
              { identity: this.options.getPublicIdentity() },
              peerId
            );
            this.messageDedup.addMessageId(
              roomId,
              messageId,
              actionId,
              originIdentity.idPublicKey
            );
            sendAction({
              messageId,
              originIdentity,
              relayIdentity: this.options.getPublicIdentity(),
              payload,
            } as EnhancedDataPayload<T>);
            receiver(
              payload,
              {
                trysteroId: peerId,
                originIdentity,
                relayIdentity,
              },
              metadata
            );
          } catch (error) {
            console.error('Failed to resolve identity:', error);
          }
        }
      );
    };

    return [proxySendAction, proxyReceiveAction, actionProgress];
  }

  createPeerResponseAction<
    T extends DataPayload & { targets: string[] },
    R extends DataPayload & { target: string },
  >(
    actionId: string,
    responseActionId: string,
    roomId: string
  ): {
    sendRoomAction: (data: T) => void;
    receiveRoomAction: ModifiedActionReceiver<T>;
    sendRespondRoomAction: (data: R) => void;
    receiveResponseRoomAction: (
      onResponse?: (data: R, context: RoomActionContext) => void
    ) => void;
    getResponseRecord: () => Record<string, R | null>;
  } | null {
    const roomSend = this.createRoomAction<T>(actionId, roomId);
    const roomRespond = this.createRoomAction<R>(responseActionId, roomId);
    if (!roomSend || !roomRespond) {
      return null;
    }
    const [sendRoomAction, receiveRoomAction] = roomSend;
    const [sendRespondRoomAction, receiveResponseRoomActionBase] =
      roomRespond;

    let responseRecord: Record<string, R | null> = {};

    const sendRoomActionWithTracking = (data: T & { targets: string[] }) => {
      const { targets } = data;
      responseRecord = targets.reduce(
        (acc, target) => {
          acc[target] = null;
          return acc;
        },
        {} as Record<string, R | null>
      );
      void sendRoomAction(data);
    };

    const receiveResponseRoomAction = (
      onResponse?: (data: R, context: RoomActionContext) => void
    ) => {
      receiveResponseRoomActionBase(
        (data, { originIdentity: identity, relayIdentity, trysteroId }) => {
          onResponse?.(data, {
            trysteroId,
            originIdentity: identity,
            relayIdentity,
          });
          if (
            Object.prototype.hasOwnProperty.call(
              responseRecord,
              identity.idPublicKey
            )
          ) {
            responseRecord = {
              ...responseRecord,
              [identity.idPublicKey]: data,
            };
          }
        }
      );
    };

    return {
      sendRoomAction: sendRoomActionWithTracking,
      receiveRoomAction,
      sendRespondRoomAction,
      receiveResponseRoomAction,
      getResponseRecord: () => responseRecord,
    };
  }

  createSignatureAction<
    T extends DataPayload &
      Record<string, unknown> & {
        targets: string[];
        payloadToSign: string;
        initiatorSignature: string;
        requestKey?: string;
        sourcePlayer?: string;
      },
    R extends DataPayload & SignatureResponsePayload,
  >(
    actionId: string,
    roomId: string
  ): {
    sendSignatureRequest: (
      data: T,
      options?: { timeoutMs?: number }
    ) => Promise<Record<string, R | null>>;
    installVerifyFunction: (
      verify: (
        data: T,
        context: RoomActionContext
      ) => string | void | Promise<string | void>
    ) => void;
    getResponseRecord: () => Record<string, R | null>;
    get waitingOnPeers(): boolean;
    dispose: () => void;
  } | null {
    const responseActionId = `${actionId}R`;
    const peer = this.createPeerResponseAction<T, R>(
      actionId,
      responseActionId,
      roomId
    );
    if (!peer) {
      return null;
    }

    const roomActionKey = buildRoomActionKey(actionId, roomId);
    let lastRequestKey: string | null = null;
    let waitingOnPeers = false;

    const getResponseRecord = (): Record<string, R | null> => {
      if (!lastRequestKey) {
        return {};
      }
      const req = this.signatureStore
        .getState()
        .getRequest(roomActionKey, lastRequestKey);
      if (!req) {
        return {};
      }
      return buildCombinedResponseRecord(req) as Record<string, R | null>;
    };

    peer.receiveResponseRoomAction((data, { originIdentity }) => {
      let resolvedRequestKey = data.requestKey;
      if (!resolvedRequestKey) {
        const roomRequests = this.signatureStore
          .getState()
          .getRoomActionRequests(roomActionKey);
        if (roomRequests) {
          const candidates = Object.entries(roomRequests).filter(([, req]) =>
            req.targets.includes(originIdentity.idPublicKey)
          );
          if (candidates.length === 1) {
            resolvedRequestKey = candidates[0][0];
          } else if (candidates.length > 1) {
            candidates.sort((a, b) => b[1].createdAt - a[1].createdAt);
            resolvedRequestKey = candidates[0][0];
          }
        }
      }
      if (!resolvedRequestKey) {
        return;
      }
      this.signatureStore.getState().updateResponse(
        roomActionKey,
        resolvedRequestKey,
        originIdentity.idPublicKey,
        data
      );
      const requestId = buildSignatureRequestId(
        roomActionKey,
        resolvedRequestKey
      );
      const timeoutIds = this.signatureTimeoutIds.get(requestId);
      const timeoutId = timeoutIds?.[originIdentity.idPublicKey];
      if (timeoutId) {
        clearTimeout(timeoutId);
        delete timeoutIds?.[originIdentity.idPublicKey];
      }
      const context = this.signatureRequestContexts.get(requestId);
      if (context) {
        context.attemptTargets.delete(originIdentity.idPublicKey);
        context.pendingTargets.delete(originIdentity.idPublicKey);
        this.checkAndMaybeAdvance(resolvedRequestKey, context);
      }
    });

    const sendSignatureRequest = (
      data: T,
      options?: { timeoutMs?: number }
    ): Promise<Record<string, R | null>> => {
      const targets = data.targets;
      if (targets.length === 0) {
        return Promise.resolve({});
      }
      const initiatorId =
        this.options.currentIdentity?.idPublicKey ??
        data.sourcePlayer ??
        'unknown';
      const requestKey =
        data.requestKey ??
        buildSignatureRequestKey(actionId, initiatorId, data.payloadToSign);
      const requestId = buildSignatureRequestId(roomActionKey, requestKey);
      if (this.signatureRequestResolvers.has(requestId)) {
        return Promise.reject(
          new Error('A signature request is already in progress.')
        );
      }
      const timeoutMs =
        options?.timeoutMs ?? DEFAULT_SIGNATURE_REQUEST_TIMEOUT_MS;
      const maxAttempts = DEFAULT_SIGNATURE_REQUEST_MAX_ATTEMPTS;
      const retryDelayMs = DEFAULT_SIGNATURE_REQUEST_RETRY_DELAY_MS;

      const responseRecordInit = targets.reduce(
        (acc, target) => {
          acc[target] = null;
          return acc;
        },
        {} as Record<string, R | null>
      );
      const timeoutRecord = targets.reduce(
        (acc, target) => {
          acc[target] = null;
          return acc;
        },
        {} as Record<string, R | null>
      );
      this.signatureStore.getState().setRequest(roomActionKey, requestKey, {
        targets,
        responseRecord: responseRecordInit,
        timeoutRecord,
        createdAt: Date.now(),
      });
      lastRequestKey = requestKey;
      waitingOnPeers = false;

      const promise = new Promise<Record<string, R | null>>((resolve) => {
        this.signatureRequestResolvers.set(requestId, (record) =>
          resolve(record as Record<string, R | null>)
        );
      });

      const finalizeRequest = () => {
        const request = this.signatureStore
          .getState()
          .getRequest(roomActionKey, requestKey);
        const combined = request
          ? buildCombinedResponseRecord(request)
          : ({} as Record<string, R | null>);
        const resolver = this.signatureRequestResolvers.get(requestId);
        if (resolver) {
          this.signatureRequestResolvers.delete(requestId);
          resolver(combined);
        }
        const timeoutIds = this.signatureTimeoutIds.get(requestId);
        if (timeoutIds) {
          Object.values(timeoutIds).forEach((id) => clearTimeout(id));
          this.signatureTimeoutIds.delete(requestId);
        }
        this.signatureStore.getState().clearRequest(roomActionKey, requestKey);
        this.signatureRequestContexts.delete(requestId);
        waitingOnPeers = false;
      };

      const context: SignatureRequestContext = {
        pendingTargets: new Set(targets),
        attemptTargets: new Set(),
        attempt: 0,
        maxAttempts,
        retryDelayMs,
        resolve: (record) => {
          const resolver = this.signatureRequestResolvers.get(requestId);
          if (resolver) {
            this.signatureRequestResolvers.delete(requestId);
            resolver(record);
          }
        },
        startAttempt: () => {},
        finalize: finalizeRequest,
      };
      this.signatureRequestContexts.set(requestId, context);

      const maybeAdvance = () => {
        if (context.attemptTargets.size > 0) {
          return;
        }
        if (context.pendingTargets.size === 0) {
          finalizeRequest();
          return;
        }
        if (context.attempt >= context.maxAttempts) {
          finalizeRequest();
          return;
        }
        if (context.retryTimerId) {
          return;
        }
        context.retryTimerId = setTimeout(() => {
          context.retryTimerId = undefined;
          context.startAttempt(Array.from(context.pendingTargets));
        }, context.retryDelayMs);
      };

      const startAttempt = (attemptTargets: string[]) => {
        if (attemptTargets.length === 0) {
          finalizeRequest();
          return;
        }
        context.attempt += 1;
        context.attemptTargets = new Set(attemptTargets);
        if (context.attempt > 1) {
          waitingOnPeers = true;
        }
        const dataWithKey = {
          ...(data as Record<string, unknown>),
          requestKey,
          targets: attemptTargets,
        } as T;
        peer.sendRoomAction(dataWithKey);

        attemptTargets.forEach((target) => {
          const timeoutId = setTimeout(() => {
            this.signatureStore.getState().updateTimeout(
              roomActionKey,
              requestKey,
              target,
              {
                target,
                status: 'timeout',
                error: `Timed out after ${timeoutMs}ms`,
                requestKey,
              } as R
            );
            const storedContext = this.signatureRequestContexts.get(requestId);
            if (!storedContext) {
              return;
            }
            storedContext.attemptTargets.delete(target);
            if (storedContext.attempt >= storedContext.maxAttempts) {
              storedContext.pendingTargets.delete(target);
            }
            const timeoutEntry = this.signatureTimeoutIds.get(requestId);
            if (timeoutEntry) {
              delete timeoutEntry[target];
            }
            maybeAdvance();
          }, timeoutMs);
          const timeoutEntry = this.signatureTimeoutIds.get(requestId) ?? {};
          timeoutEntry[target] = timeoutId;
          this.signatureTimeoutIds.set(requestId, timeoutEntry);
        });
      };
      context.startAttempt = startAttempt;

      startAttempt(targets);

      return promise;
    };

    const installVerifyFunction = (
      customVerify: (
        data: T,
        context: RoomActionContext
      ) => string | void | Promise<string | void>
    ) => {
      peer.receiveRoomAction(async (data, context) => {
        if (
          !this.options.currentIdentity?.idPublicKey ||
          context.originIdentity.idPublicKey ===
            this.options.currentIdentity.idPublicKey
        ) {
          return;
        }
        if (!data.targets.includes(this.options.currentIdentity.idPublicKey)) {
          return;
        }
        if (!data.initiatorSignature) {
          peer.sendRespondRoomAction({
            target: context.originIdentity.idPublicKey,
            status: 'error',
            error: 'Missing initiator signature.',
            requestKey: data.requestKey,
          } as R);
          return;
        }

        const isInitiatorSignatureValid = this.options.verify(
          data.initiatorSignature,
          data.payloadToSign,
          context.originIdentity.idPublicKey,
          roomId
        );
        if (!isInitiatorSignatureValid) {
          peer.sendRespondRoomAction({
            target: context.originIdentity.idPublicKey,
            status: 'error',
            error: 'Initiator signature verification failed.',
            requestKey: data.requestKey,
          } as R);
          return;
        }

        let verificationError: string | void;
        try {
          verificationError = await Promise.resolve(
            customVerify(data, context)
          );
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : 'Verification failed';
          peer.sendRespondRoomAction({
            target: context.originIdentity.idPublicKey,
            status: 'error',
            error: errorMessage,
            requestKey: data.requestKey,
          } as R);
          return;
        }
        if (typeof verificationError === 'string') {
          this.notifyError(verificationError);
          peer.sendRespondRoomAction({
            target: context.originIdentity.idPublicKey,
            status: 'error',
            error: verificationError,
            requestKey: data.requestKey,
          } as R);
          return;
        }

        try {
          const signature = await this.options.sign(
            data.payloadToSign,
            roomId
          );
          peer.sendRespondRoomAction({
            target: context.originIdentity.idPublicKey,
            status: 'ok',
            signature,
            requestKey: data.requestKey,
          } as R);
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : 'Failed to sign payload';
          peer.sendRespondRoomAction({
            target: context.originIdentity.idPublicKey,
            status: 'error',
            error: errorMessage,
            requestKey: data.requestKey,
          } as R);
        }
      });
    };

    return {
      sendSignatureRequest,
      installVerifyFunction,
      getResponseRecord,
      get waitingOnPeers() {
        return waitingOnPeers;
      },
      dispose: () => {},
    };
  }

  private checkAndMaybeAdvance(
    requestKey: string,
    context: SignatureRequestContext
  ): void {
    if (context.attemptTargets.size > 0) {
      return;
    }
    if (context.pendingTargets.size === 0) {
      context.finalize();
      return;
    }
    if (context.attempt >= context.maxAttempts) {
      context.finalize();
      return;
    }
    if (context.retryTimerId) {
      return;
    }
    context.retryTimerId = setTimeout(() => {
      context.retryTimerId = undefined;
      context.startAttempt(Array.from(context.pendingTargets));
    }, context.retryDelayMs);
  }
}
