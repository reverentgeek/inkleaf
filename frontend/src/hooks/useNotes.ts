import { useCallback, useEffect, useMemo, useRef } from "react";
import { api } from "../api/client";
import { useAppStore } from "../stores/appStore";
import type { NoteDraft } from "../lib/drafts";
import { editNote, flushNote } from "../lib/saveNote";

export function useNotes() {
  const {
    notes: savedNotes,
    setNotes,
    trashNotes,
    setTrashNotes,
    activeNoteId,
    setActiveNoteId,
    activeTag,
    showToast,
    drafts,
    addNote,
  } = useAppStore();

  // Keep the last SQLite snapshot separate. A recovered draft can outlive
  // its original note and must still be available to save as a copy.
  const notes = useMemo(
    () => [
      ...Object.values(drafts).map((draft) => draft.note),
      ...savedNotes.filter((note) => !drafts[note._id]),
    ],
    [savedNotes, drafts],
  );

  // Bumps when a background sync pulls remote changes into the local store
  // (e.g. edits from another device, or the initial pull on a fresh machine).
  const syncRevision = useAppStore((s) =>
    s.syncStatus?.lastError === "Backend unreachable"
      ? null
      : s.syncStatus?.revision,
  );
  const libraryRevision = useAppStore((s) => s.libraryRevision);
  const requestNumber = useRef(0);
  const trashRequestNumber = useRef(0);

  const fetchNotes = useCallback(async () => {
    try {
      const request = ++requestNumber.current;
      const before = useAppStore.getState().notes;
      const data = await api.notes.list();
      if (request !== requestNumber.current) return;

      const latest = useAppStore.getState().notes;
      if (before === latest) {
        setNotes(data);
        return;
      }

      // Reapply only local changes made during this GET. Unchanged rows
      // missing from the response were removed remotely. Drafts stay in
      // their separate overlay, even when the saved snapshot changes.
      const merged = new Map(data.map((note) => [note._id, note]));
      const prior = new Map(before.map((note) => [note._id, note]));
      for (const note of latest) {
        const changed = prior.get(note._id) !== note;
        prior.delete(note._id);
        const incoming = merged.get(note._id);
        if (changed && (!incoming || note.updatedAt > incoming.updatedAt)) {
          merged.set(note._id, note);
        }
      }
      // IDs left over were trashed locally while the GET was in flight.
      for (const id of prior.keys()) merged.delete(id);
      setNotes([...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    } catch (err) {
      console.error("Failed to fetch notes:", err);
    }
  }, [setNotes]);

  const fetchTrash = useCallback(async () => {
    try {
      const request = ++trashRequestNumber.current;
      const data = await api.notes.trash();
      if (request === trashRequestNumber.current) setTrashNotes(data);
    } catch (err) {
      console.error("Failed to fetch trash:", err);
    }
  }, [setTrashNotes]);

  useEffect(() => {
    if (syncRevision === null) return;
    fetchNotes();
    fetchTrash();
  }, [fetchNotes, fetchTrash, syncRevision, libraryRevision]);

  const filteredNotes = useMemo(() => {
    if (!activeTag) return notes;
    return notes.filter((n) =>
      n.tags.some((t) => t === activeTag || t.startsWith(activeTag + "/")),
    );
  }, [notes, activeTag]);

  const createNote = useCallback(async () => {
    try {
      const note = await api.notes.create({
        title: "Untitled",
        markdown: "",
        tags: activeTag ? [activeTag] : [],
        notebookId: "default",
      });
      addNote(note);
      return note;
    } catch (err) {
      showToast({ message: "Couldn’t create a note. Check the local server." });
    }
  }, [activeTag, addNote, showToast]);

  const saveDraftAsCopy = useCallback(
    async (id: string) => {
      const draft = useAppStore.getState().drafts[id];
      if (!draft) return;
      try {
        const { title, markdown, tags, notebookId } = draft.note;
        const copy = await api.notes.create({
          title: `${title} (Recovered)`,
          markdown,
          tags,
          notebookId,
        });
        addNote(copy, draft);
        await fetchNotes();
      } catch {
        showToast({
          message: "Couldn't save the copy. Your draft is still here.",
        });
      }
    },
    [addNote, fetchNotes, showToast],
  );

  const discardDraft = useCallback((draft: NoteDraft) => {
    useAppStore.getState().discardDraft(draft);
    // The cached snapshot may predate a conflict or a lost PUT response.
    // Discard works offline too. No create, update or delete is issued.
    void fetchNotes();
    void fetchTrash();
  }, [fetchNotes, fetchTrash]);

  // Restore a trashed note back to the active list.
  const restoreNote = useCallback(
    async (id: string) => {
      try {
        await api.notes.restore(id);
        await Promise.all([fetchNotes(), fetchTrash()]);
      } catch (err) {
        console.error("Failed to restore note:", err);
      }
    },
    [fetchNotes, fetchTrash],
  );

  const deleteNote = useCallback(
    async (id: string) => {
      const note = notes.find((n) => n._id === id);
      try {
        if (!(await flushNote(id))) {
          showToast({
            message:
              "Resolve the unsaved draft before moving this note to Trash.",
          });
          return;
        }
        // Soft delete — the note moves to the trash and can be restored.
        await api.notes.delete(id);
        const current = useAppStore.getState();
        setNotes(current.notes.filter((n) => n._id !== id));
        if (current.activeNoteId === id) {
          setActiveNoteId(null);
        }
        fetchTrash();
        showToast({
          message: `“${note?.title || "Untitled"}” moved to Trash`,
          actionLabel: "Undo",
          onAction: () => restoreNote(id),
        });
      } catch (err) {
        console.error("Failed to delete note:", err);
      }
    },
    [notes, setNotes, setActiveNoteId, fetchTrash, showToast, restoreNote],
  );

  // Permanently remove a trashed note (not recoverable).
  const permanentDeleteNote = useCallback(
    async (id: string) => {
      try {
        await api.notes.permanentDelete(id);
        setTrashNotes(trashNotes.filter((n) => n._id !== id));
        // Trash keeps the star so Undo and Restore bring it back. The route
        // returns 404 unless it marked this trashed note, so success is a
        // confirmed local purge. Never infer one from a missing list entry.
        useAppStore.getState().forgetFavorites([id]);
      } catch (err) {
        console.error("Failed to permanently delete note:", err);
      }
    },
    [trashNotes, setTrashNotes],
  );

  // Permanently remove every trashed note.
  const emptyTrash = useCallback(async () => {
    try {
      const { ids } = await api.notes.emptyTrash();
      setTrashNotes([]);
      // Forget exactly the IDs the server marked, not this window's
      // possibly stale Trash list.
      useAppStore.getState().forgetFavorites(ids ?? []);
    } catch (err) {
      console.error("Failed to empty trash:", err);
    }
  }, [setTrashNotes]);

  // Resolve the selection from either list so a trashed note can be previewed.
  const activeNote =
    notes.find((n) => n._id === activeNoteId) ||
    trashNotes.find((n) => n._id === activeNoteId) ||
    null;

  return {
    notes,
    trashNotes,
    filteredNotes,
    activeNote,
    activeNoteId,
    setActiveNoteId,
    fetchNotes,
    fetchTrash,
    createNote,
    updateNote: editNote,
    saveDraftAsCopy,
    discardDraft,
    drafts,
    deleteNote,
    restoreNote,
    permanentDeleteNote,
    emptyTrash,
  };
}
