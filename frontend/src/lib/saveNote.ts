import { api, type Note } from "../api/client";
import { useAppStore } from "../stores/appStore";

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const writes = new Map<string, Promise<void>>();
// Work that must settle before this note's next save, such as a "Create
// and link" whose reply was lost (its replay may advance the version).
const beforeSave = new Map<string, () => Promise<void>>();

export function setBeforeSave(id: string, task: (() => Promise<void>) | null) {
  if (task) beforeSave.set(id, task);
  else beforeSave.delete(id);
}

export function editNote(id: string, data: Partial<Note>) {
  const state = useAppStore.getState();
  const current =
    state.drafts[id]?.note ?? state.notes.find((n) => n._id === id);
  if (!current) return;
  state.setDraft(id, { note: { ...current, ...data }, state: "saving" });
  clearTimeout(timers.get(id));
  timers.set(
    id,
    setTimeout(() => void flushNote(id), 400),
  );
}

// A flush runs behind any earlier PUT for this ID. Read the draft only when
// previous writes have settled, so the next request gets the latest revision.
export async function flushNote(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  const job = (writes.get(id) ?? Promise.resolve()).then(async () => {
    await beforeSave.get(id)?.().catch(() => {});
    const draft = useAppStore.getState().drafts[id];
    if (!draft || draft.state !== "saving") return;
    const { title, markdown, tags, notebookId, updatedAt } = draft.note;
    try {
      const saved = await api.notes.update(
        id,
        { title, markdown, tags, notebookId },
        updatedAt,
      );
      useAppStore.getState().acknowledgeSave(saved, draft);
    } catch (err) {
      const state = useAppStore.getState();
      const latest = state.drafts[id];
      if (!latest) return;
      const status = (err as { status?: number }).status;
      // An edit during an unsuccessful request has its own retry scheduled.
      if (latest !== draft && status !== 409 && status !== 404) return;
      state.setDraft(id, {
        note: latest.note,
        state: status === 409 || status === 404 ? "conflict" : "error",
        tooLarge: status === 413,
        error: err instanceof Error ? err.message : "Save failed",
      });
    }
  });
  writes.set(id, job);
  try {
    await job;
  } finally {
    if (writes.get(id) === job) writes.delete(id);
  }
  return !useAppStore.getState().drafts[id];
}

/**
 * Runs `task` in this note's write queue, after any save in flight and
 * before any save requested meanwhile, so that save reads the revision the
 * task produced. Used by "Create and link", which edits the source on the
 * server.
 */
export function runExclusive<T>(id: string, task: () => Promise<T>): Promise<T> {
  const job = (writes.get(id) ?? Promise.resolve()).then(task);
  const settled = job.then(
    () => {},
    () => {},
  );
  writes.set(id, settled);
  void settled.then(() => {
    if (writes.get(id) === settled) writes.delete(id);
  });
  return job;
}

export function retrySave(id: string) {
  editNote(id, {});
  return flushNote(id);
}
