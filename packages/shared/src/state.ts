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
 * Keys that a `recordOnce` call in this worker holds between its read and its
 * write. Plugin state has no compare-and-set, so two calls that run at the
 * same time can both read nothing. The host can give one event to a worker
 * more than once at the same time (DIL-1181), so the claim is taken before
 * the first await.
 */
const claims = new WeakMap<InstanceStateStore, Set<string>>();

/**
 * Record `value` at `key` when nothing is there yet. Returns false when a
 * value was already recorded, or another call in this worker records it
 * now, so a repeated delivery or write is done once. The claim covers one
 * worker process only; plugin state cannot lock across processes.
 */
export async function recordOnce(store: InstanceStateStore, key: InstanceStateKey, value: unknown): Promise<boolean> {
  let held = claims.get(store);
  if (!held) {
    held = new Set();
    claims.set(store, held);
  }
  const claim = `${key.scopeKind}:${key.stateKey}`;
  if (held.has(claim)) return false;
  held.add(claim);
  try {
    if ((await store.get(key)) !== null) return false;
    await store.set(key, value);
    return true;
  } finally {
    // After the write, the stored value stops later calls; after a failed
    // write, a later call may try again.
    held.delete(claim);
  }
}
