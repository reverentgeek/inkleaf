import type { DatabaseSync } from "node:sqlite";

export type ReembedPlan<T, R> = {
  keepIndex: boolean;
  currentDimensions: number | null;
  targetDimensions: number;
  prepare: () => Promise<T>;
  drop: () => Promise<void>;
  write: (prepared: T) => Promise<R>;
  create: () => Promise<void>;
};

export async function runReembedPlan<T, R>(
  plan: ReembedPlan<T, R>,
): Promise<R> {
  if (
    plan.keepIndex &&
    plan.currentDimensions !== null &&
    plan.currentDimensions !== plan.targetDimensions
  ) {
    throw new Error(
      `--keep-index cannot use a ${plan.targetDimensions}-dimension embedding with the existing ${plan.currentDimensions}-dimension vector index.`,
    );
  }

  const prepared = await plan.prepare();
  const rebuild =
    !plan.keepIndex && plan.currentDimensions !== plan.targetDimensions;
  if (rebuild && plan.currentDimensions !== null) await plan.drop();
  const result = await plan.write(prepared);
  if (rebuild) await plan.create();
  return result;
}

export type EmbeddedNoteVersion = { id: string; updatedAt: number };

export function clearPreparedPendingFlags(
  db: DatabaseSync,
  versions: EmbeddedNoteVersion[],
): number {
  const statement = db.prepare(
    "UPDATE notes SET embedding_pending = 0 WHERE id = ? AND updated_at = ? AND dirty = 0 AND deleted = 0 AND embedding_pending = 1",
  );
  let cleared = 0;
  for (const version of versions) {
    cleared += Number(statement.run(version.id, version.updatedAt).changes);
  }
  return cleared;
}
