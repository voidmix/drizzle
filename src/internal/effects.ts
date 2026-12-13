export type Effect = () => void | Promise<void>;
export interface CommitContext {
  afterCommit(fn: Effect): void;
}

const active = new WeakMap<object, CommitContext>();

/** Explicitly managed transaction handles only. Never guess whether a raw executor committed. */
export function activeEffects(executor: object) {
  return active.get(executor);
}
export function commitContext(executor: object): CommitContext {
  return (
    active.get(executor) ?? {
      afterCommit() {
        throw new Error("afterCommit requires a managed client transaction");
      },
    }
  );
}
export function beginEffects(executor: object) {
  const parent = active.get(executor);
  const pending: Effect[] = [];
  let open = true;
  const context: CommitContext = {
    afterCommit(fn) {
      if (!open) throw new Error("Transaction already closed");
      pending.push(fn);
    },
  };
  active.set(executor, context);
  return {
    context,
    pending,
    close() {
      open = false;
      if (parent) active.set(executor, parent);
      else active.delete(executor);
    },
    parent,
  };
}

export async function flushEffects(pending: Effect[]) {
  const errors: unknown[] = [];
  for (const fn of pending) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Transaction committed but afterCommit failed");
}
