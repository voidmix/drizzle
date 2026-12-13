type CheckpointMode = "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE";
const modes = new Set(["PASSIVE", "FULL", "RESTART", "TRUNCATE"]);
interface Handle {
  exec(query: string): void;
  prepare(query: string): { get(): Record<string, unknown> | undefined };
}
export function createMaintenance(raw: Handle) {
  return {
    stats() {
      const pageCount = Number(raw.prepare("PRAGMA page_count").get()?.page_count);
      const pageSize = Number(raw.prepare("PRAGMA page_size").get()?.page_size);
      const freePages = Number(raw.prepare("PRAGMA freelist_count").get()?.freelist_count);
      return { pageCount, pageSize, freePages, bytes: pageCount * pageSize };
    },
    checkpoint(mode: CheckpointMode = "PASSIVE") {
      if (!modes.has(mode)) throw new TypeError("Invalid checkpoint mode");
      const row = raw.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
      return {
        busy: Number(row?.busy),
        log: Number(row?.log),
        checkpointed: Number(row?.checkpointed),
      };
    },
    optimize() {
      raw.exec("PRAGMA optimize");
    },
    vacuum() {
      raw.exec("VACUUM");
    },
  };
}
