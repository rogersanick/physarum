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
import type { Identity } from './identity/identity_types';
import { extractIdentity, recordSender } from './identity/identity_utils';
import {
  createExternalIdentityStore,
} from './identity/external_identity_store';
import {
  generateRandomMessageId,
  MessageDedupStore,
} from './message_dedup_store';
import {
  createSignatureRequestStore,
  type SignatureResponsePayload,
} from './signature_request_store';
import {
  buildCombinedResponseRecord,
  buildRoomActionKey,
  buildSignatureRequestId,
  buildSignatureRequestKey,
  DEFAULT_SIGNATURE_REQUEST_MAX_ATTEMPTS,
  DEFAULT_SIGNATURE_REQUEST_RETRY_DELAY_MS,
  DEFAULT_SIGNATURE_REQUEST_TIMEOUT_MS,
} from './helpers';
import {
  IDENTITY_GOSSIP_PROTOCOL_TAG,
  installIdentityGossip,
  type IdentityGossipHandle,
  type IdentityGossipProtocol,
} from './gossip_discovery/identity_gossip_protocol';

export type JsonValue =
  | null
  | string
  | number
  | boolean
  | JsonValue[]
  | { [key: string]: JsonValue };

export type { Identity } from './identity/identity_types';
export {
  type SignatureResponsePayload,
  type SignatureResponseStatus,
} from './signature_request_store';

export enum GlobalMessageType {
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

export type PhysarumRoom = Omit<Room, 'makeAction' | 'leave'> & {
  readonly roomId: string;
  readonly inner: Room;
  makeAction: <T extends DataPayload>(actionId: string) => RoomAction<T> | null;
  leave: () => Promise<void>;
  refresh: () => void;
  makePeerResponseAction<
    T extends DataPayload & { targets: string[] },
    R extends DataPayload & { target: string },
  >(
    actionId: string,
    responseActionId: string
  ): {
    sendRoomAction: (data: T) => void;
    receiveRoomAction: ModifiedActionReceiver<T>;
    sendRespondRoomAction: (data: R) => void;
    receiveResponseRoomAction: (
      onResponse?: (data: R, context: RoomActionContext) => void
    ) => void;
    getResponseRecord: () => Record<string, R | null>;
  } | null;
  makePeerSignatureAction<
    T extends DataPayload &
      Record<string, unknown> & {
        targets: string[];
        payloadToSign: string;
        initiatorSignature: string;
        requestKey?: string;
        sourcePlayer?: string;
      },
    R extends DataPayload & SignatureResponsePayload,
  >(actionId: string): {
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
  } | null;
  identityGossip?: IdentityGossipHandle;
};

export { recordSender };

export const alloc = <T>(n: number, f: (index: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => f(i));

export type ExternalIdentityStoreHandle = ReturnType<
  typeof createExternalIdentityStore
>;
export type SignatureRequestStoreHandle = ReturnType<
  typeof createSignatureRequestStore
>;

export interface PhysarumOptions {
  appId: string;
  turnConfig: TurnServerConfig[];
  getPublicIdentity: () => Identity;
  currentIdentity: Identity | null;
  sign: (payload: string, roomId?: string) => Promise<string>;
  verify: (
    signature: string,
    payload: string,
    publicKey: string,
    roomId?: string
  ) => boolean;
  joinRoom?: JoinRoom<JoinRoomConfig>;
  onError?: (message: string) => void;
  joinRoomConfigExtra?: Partial<JoinRoomConfig>;
  identityStore?: ExternalIdentityStoreHandle;
  signatureStore?: SignatureRequestStoreHandle;
  protocols?: {
    identityGossip?: IdentityGossipProtocol;
  };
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

export class Physarum {
  readonly options: PhysarumOptions;

  readonly appId: string;

  private readonly identityStore: ExternalIdentityStoreHandle;
  private readonly signatureStore: SignatureRequestStoreHandle;

  private readonly rooms = new Map<string, PhysarumRoom>();
  private readonly refreshingRooms = new Set<string>();
  private readonly messageDedup = new MessageDedupStore();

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
    this.identityStore = options.identityStore ?? createExternalIdentityStore(this.appId);
    this.signatureStore = options.signatureStore ?? createSignatureRequestStore(this.appId);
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

  getRoom(roomId: string): PhysarumRoom | undefined {
    return this.rooms.get(roomId);
  }

  getIdentityForPeer(trysteroId: string): Identity | null {
    return this.identityStore.getState().getIdentityFromTrysteroId(trysteroId);
  }

  private recordPeerIdentity(identity: Identity, trysteroId: string): void {
    recordSender(
      { identity },
      trysteroId,
      this.identityStore.getState().addConnection,
      this.options.currentIdentity
    );
  }

  private createPhysarumRoom(
    roomId: string,
    inner: Room,
    onPeerLeaveUser: (fn: (peerId: string) => void) => void
  ): PhysarumRoom {
    const self = this;
    return {
      roomId,
      inner,
      makeAction: <T extends DataPayload>(actionId: string) =>
        self.makeActionForRoom<T>(actionId, roomId, inner),
      leave: () => self.leaveRoomById(roomId),
      refresh: () => self.refreshRoomById(roomId),
      makePeerResponseAction: (actionId, responseActionId) =>
        self.makePeerResponseActionForRoom(actionId, responseActionId, roomId, inner),
      makePeerSignatureAction: (actionId) =>
        self.makePeerSignatureActionForRoom(actionId, roomId, inner),
      ping: inner.ping.bind(inner),
      getPeers: inner.getPeers.bind(inner),
      addStream: inner.addStream.bind(inner),
      removeStream: inner.removeStream.bind(inner),
      addTrack: inner.addTrack.bind(inner),
      removeTrack: inner.removeTrack.bind(inner),
      replaceTrack: inner.replaceTrack.bind(inner),
      onPeerJoin: inner.onPeerJoin.bind(inner),
      onPeerLeave: onPeerLeaveUser,
      onPeerStream: inner.onPeerStream.bind(inner),
      onPeerTrack: inner.onPeerTrack.bind(inner),
    };
  }

  joinRoom(roomId: string): PhysarumRoom | null {
    if (!roomId || !this.options.currentIdentity) {
      return null;
    }
    if (this.refreshingRooms.has(roomId)) {
      return null;
    }

    const existingRoom = this.rooms.get(roomId);
    if (existingRoom) {
      return existingRoom;
    }

    const inner = this.joinImpl(this.buildJoinConfig(), roomId, {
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

    // Trystero stores a single onPeerLeave listener (assignment, not multicast).
    // Register once on `inner` and forward app callbacks separately so user code
    // cannot replace identity cleanup.
    let userOnPeerLeave: (peerId: string) => void = () => {};
    inner.onPeerLeave((peerId) => {
      const identity = this.identityStore
        .getState()
        .getIdentityFromTrysteroId(peerId);
      if (identity) {
        this.identityStore.getState().deleteConnection(identity);
      }
      userOnPeerLeave(peerId);
    });
    const room = this.createPhysarumRoom(roomId, inner, (fn) => {
      userOnPeerLeave = fn;
    });

    const gossipProtocol = this.options.protocols?.identityGossip;
    if (gossipProtocol?._tag === IDENTITY_GOSSIP_PROTOCOL_TAG) {
      const identityGossip = installIdentityGossip({
        roomId,
        room,
        currentIdentity: this.options.currentIdentity,
        identityStore: this.identityStore,
        options: gossipProtocol.options,
      });
      Object.assign(room, { identityGossip });
    }

    this.rooms.set(roomId, room);

    return room;
  }

  private leaveRoomById(roomId: string): Promise<void> {
    const wrap = this.rooms.get(roomId);
    if (!wrap) {
      return Promise.resolve();
    }
    wrap.identityGossip?.dispose();
    this.rooms.delete(roomId);
    const leavePromise = wrap.inner.leave();
    this.messageDedup.resetRoom(roomId);
    return leavePromise;
  }

  private refreshRoomById(roomId: string): void {
    if (this.refreshingRooms.has(roomId)) {
      return;
    }
    this.refreshingRooms.add(roomId);
    void this.leaveRoomById(roomId);
    setTimeout(() => {
      this.refreshingRooms.delete(roomId);
      this.joinRoom(roomId);
    }, 1000);
  }

  dispose(): void {
    for (const roomId of [...this.rooms.keys()]) {
      void this.leaveRoomById(roomId);
    }
    this.refreshingRooms.clear();
    this.messageDedup.resetAll();

    for (const [, record] of this.signatureTimeoutIds) {
      Object.values(record).forEach(clearTimeout);
    }
    this.signatureTimeoutIds.clear();
    this.signatureRequestResolvers.clear();
    this.signatureRequestContexts.clear();
  }

  private makeActionForRoom<T extends DataPayload>(
    actionId: string,
    roomId: string,
    innerRoom: Room
  ): RoomAction<T> | null {
    const [sendAction, receiveAction, actionProgress] =
      innerRoom.makeAction<EnhancedDataPayload<T>>(actionId);
    const [sendResponseIdentity, receiveResponseIdentity] =
      innerRoom.makeAction<{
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

  private makePeerResponseActionForRoom<
    T extends DataPayload & { targets: string[] },
    R extends DataPayload & { target: string },
  >(
    actionId: string,
    responseActionId: string,
    roomId: string,
    innerRoom: Room
  ): {
    sendRoomAction: (data: T) => void;
    receiveRoomAction: ModifiedActionReceiver<T>;
    sendRespondRoomAction: (data: R) => void;
    receiveResponseRoomAction: (
      onResponse?: (data: R, context: RoomActionContext) => void
    ) => void;
    getResponseRecord: () => Record<string, R | null>;
  } | null {
    const roomSend = this.makeActionForRoom<T>(actionId, roomId, innerRoom);
    const roomRespond = this.makeActionForRoom<R>(
      responseActionId,
      roomId,
      innerRoom
    );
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

  private makePeerSignatureActionForRoom<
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
    roomId: string,
    innerRoom: Room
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
    const peer = this.makePeerResponseActionForRoom<T, R>(
      actionId,
      responseActionId,
      roomId,
      innerRoom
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
