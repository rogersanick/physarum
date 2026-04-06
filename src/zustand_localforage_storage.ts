import localForage from 'localforage';
import { type StateCreator } from 'zustand/vanilla';

interface LocalForageLike {
  getItem<T>(key: string): Promise<T | null>;
  setItem<T>(key: string, value: T): Promise<T>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

interface NamespacedStorageOptions {
  /** Same value as Trystero `joinRoom` config `appId` (namespaces LocalForage keys). */
  appId: string;
  /** Namespace for the storage (default "app"). */
  namespace: string;
  /** Version number included in namespaced keys (default 1). */
  version: number;
  /** Delimiter between namespace segments (default ":"). */
  separator?: string;
}

export interface NamespacedKeyValueStorage {
  getItem<T>(key: string): Promise<T | null>;
  setItem<T>(key: string, value: T): Promise<void>;
  removeItem(key: string): Promise<void>;
  listKeys(): Promise<string[]>;
}

export interface KeyValuePersistCollection<S> {
  stateKey: keyof S;
  prefix: string;
  encodeKey?: (key: string) => string;
  decodeKey?: (key: string) => string;
}

export interface KeyValuePersistOptions<S> extends NamespacedStorageOptions {
  collections: Array<KeyValuePersistCollection<S>>;
  storage?: NamespacedKeyValueStorage;
  onHydrate?: () => void;
  onFinishHydration?: () => void;
}

const buildNamespacedKey = (
  appNamespace: string,
  namespace: string,
  key: string,
  separator: string,
  version: number
): string => {
  if (!namespace) {
    throw new Error('Namespace must be provided for namespaced storage keys');
  }

  const versionSegment = `v${version}`;
  return `${appNamespace}${separator}${namespace}${separator}${versionSegment}${separator}${key}`;
};

/**
 * Namespaced key/value storage where each key is stored as its own JSON value.
 */
export const createLocalForageNamespacedKeyValueStorage = (
  options: NamespacedStorageOptions,
  instance: LocalForageLike = localForage
): NamespacedKeyValueStorage => {
  const separator = options.separator ?? ':';
  const prefix = `${options.appId}${separator}${options.namespace}${separator}v${options.version}${separator}`;
  const buildKey = (key: string) =>
    buildNamespacedKey(
      options.appId,
      options.namespace,
      key,
      separator,
      options.version
    );

  return {
    getItem: async <T>(key: string) => {
      const namespacedKey = buildKey(key);
      const value = await instance.getItem<string>(namespacedKey);
      if (value == null) return null;
      return JSON.parse(value) as T;
    },
    setItem: async <T>(key: string, value: T) => {
      const namespacedKey = buildKey(key);
      await instance.setItem(namespacedKey, JSON.stringify(value));
    },
    removeItem: async (key: string) => {
      const namespacedKey = buildKey(key);
      await instance.removeItem(namespacedKey);
    },
    listKeys: async () => {
      const keys = await instance.keys();
      return keys
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
    },
  };
};

const defaultEncodeKey = (key: string) => encodeURIComponent(key);
const defaultDecodeKey = (key: string) => decodeURIComponent(key);

export const keyValuePersist =
  <S>(options: KeyValuePersistOptions<S>) =>
  (config: StateCreator<S>): StateCreator<S> =>
  (set, get, api) => {
    const storage =
      options.storage ??
      createLocalForageNamespacedKeyValueStorage({
        appId: options.appId,
        namespace: options.namespace,
        version: options.version,
        separator: options.separator,
      });

    const collections = options.collections.map((collection) => ({
      ...collection,
      prefix: `${collection.prefix}:`,
      encodeKey: collection.encodeKey ?? defaultEncodeKey,
      decodeKey: collection.decodeKey ?? defaultDecodeKey,
    }));

    let isHydrating = true;
    let pendingWrite = Promise.resolve();

    const persistCollectionDiff = async <V>(
      prevMap: Record<string, V>,
      nextMap: Record<string, V>,
      collection: KeyValuePersistCollection<S> & {
        prefix: string;
        encodeKey: (key: string) => string;
      }
    ) => {
      const keys = new Set([
        ...Object.keys(prevMap ?? {}),
        ...Object.keys(nextMap ?? {}),
      ]);

      for (const key of keys) {
        const prevValue = prevMap[key];
        const nextValue = nextMap[key];
        const storageKey = `${collection.prefix}${collection.encodeKey(key)}`;
        if (nextValue === undefined) {
          if (prevValue !== undefined) {
            await storage.removeItem(storageKey);
          }
          continue;
        }
        if (prevValue !== nextValue) {
          await storage.setItem(storageKey, nextValue);
        }
      }
    };

    const persistDiff = async (prevState: S, nextState: S) => {
      await Promise.all(
        collections.map((collection) =>
          persistCollectionDiff(
            (prevState[collection.stateKey] as Record<string, unknown>) ?? {},
            (nextState[collection.stateKey] as Record<string, unknown>) ?? {},
            collection
          )
        )
      );
    };

    const queuePersist = (prevState: S, nextState: S) => {
      if (isHydrating) return;
      pendingWrite = pendingWrite
        .then(() => persistDiff(prevState, nextState))
        .catch((error) => {
          console.error('Failed to persist key-value store', error);
        });
    };

    const setWithPersistence: typeof set = (partial, replace) => {
      const prevState = get();
      set(partial as S, replace as unknown as any);
      const nextState = get();
      queuePersist(prevState, nextState);
    };

    const originalSetState = api.setState;
    api.setState = ((partial, replace) => {
      const prevState = get();
      originalSetState(partial as S, replace as unknown as any);
      const nextState = get();
      queuePersist(prevState, nextState);
    }) as typeof api.setState;

    const hydrate = async () => {
      options.onHydrate?.();
      try {
        const keys = await storage.listKeys();
        const maps: Partial<Record<keyof S, Record<string, unknown>>> = {};
        for (const collection of collections) {
          maps[collection.stateKey] = {};
        }

        await Promise.all(
          keys.map(async (key) => {
            for (const collection of collections) {
              if (!key.startsWith(collection.prefix)) {
                continue;
              }
              const rawKey = collection.decodeKey(
                key.slice(collection.prefix.length)
              );
              const value = await storage.getItem<unknown>(key);
              if (value == null) {
                return;
              }
              (maps[collection.stateKey] as Record<string, unknown>)[rawKey] =
                value;
              return;
            }
          })
        );

        const hydratedState = collections.reduce<Partial<S>>(
          (acc, collection) => {
            acc[collection.stateKey] = maps[collection.stateKey] as S[keyof S];
            return acc;
          },
          {}
        );
        api.setState(hydratedState as S);
      } finally {
        isHydrating = false;
        options.onFinishHydration?.();
      }
    };

    void hydrate();

    return config(setWithPersistence, get, api);
  };
