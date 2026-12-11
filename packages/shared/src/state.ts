/**
 * Plugin-state helpers. Plugin state cannot be listed, so every key is a
 * known name in the instance scope.
 */

/** A plugin-state key in the instance scope. */
export interface InstanceStateKey {
  scopeKind: "instance";
  stateKey: string;
}

/** The plugin-state operations the shared helpers need; `ctx.state` has them. */
export interface InstanceStateStore {
  get(key: InstanceStateKey): Promise<unknown>;
  set(key: InstanceStateKey, value: unknown): Promise<void>;
}

/** The instance-scope key for a state key name. */
export function instanceKey<const K extends string>(stateKey: K) {
  return { scopeKind: "instance", stateKey } as const;
}

/**
 * Record `value` at `key` when nothing is there yet. Returns false when a
 * value was already recorded, so a repeated delivery or write is done once.
 */
export async function recordOnce(store: InstanceStateStore, key: InstanceStateKey, value: unknown): Promise<boolean> {
  if ((await store.get(key)) !== null) return false;
  await store.set(key, value);
  return true;
}
