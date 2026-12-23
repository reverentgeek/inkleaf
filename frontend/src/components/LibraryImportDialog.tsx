import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  LIBRARY_ARCHIVE_LIMITS,
  MAX_NOTE_BYTES,
  type LibraryImportReceipt,
} from "@inkleaf/library-archive";
import { MAX_ARCHIVE_BYTES } from "@inkleaf/library-archive/reader";
import { useAppStore } from "../stores/appStore";
import { abortable } from "../lib/abortable";
import { ArchiveTooLarge, pickLibraryArchive } from "../lib/fileIO";
import {
  LibraryImportError,
  analyzeArchive,
  buildPlan,
  cancelledImport,
  defaultChoice,
  keepChoices,
  previewArchive,
  rejectUnreadable,
  runImport,
  type ArchiveAnalysis,
  type ImportChoice,
  type ImportPlan,
  type ImportPreview,
  type ImportProgress,
} from "../lib/libraryImport";
import { ChoiceList, PlainList, labelNotes } from "./LibraryImportLists";

interface LibraryImportDialogProps {
  open: boolean;
  onClose: () => void;
}

type Phase =
  | { name: "start" }
  | { name: "opening" }
  | { name: "reading"; done: number; total: number }
  | { name: "checking" }
  | { name: "review" }
  | { name: "importing"; progress: ImportProgress; cancellable: boolean }
  | { name: "done"; receipt: LibraryImportReceipt }
  | { name: "error"; message: string; details: string[] };

function plural(count: number, one: string, many = one + "s") {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

function formatBytes(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Non-zero counts, such as "3 to import, 1 left out". */
function describe(parts: Array<[number, string]>) {
  return parts
    .filter(([count]) => count > 0)
    .map(([count, what]) => `${count.toLocaleString()} ${what}`)
    .join(", ") || "not decided yet";
}

/** What the import button will do, in one sentence. */
function describeSelection({ counts, entries, undecided }: ImportPlan) {
  if (!entries.length) return undecided.length ? "" : "Every note is left out.";
  const parts: string[] = [];
  const imported = counts.active + counts.trash;
  if (imported) {
    const notes = [
      counts.trash && `${counts.trash.toLocaleString()} in Trash`,
      counts.copies && `${counts.copies.toLocaleString()} as ${counts.copies === 1 ? "a copy" : "copies"}`,
    ].filter(Boolean);
    parts.push(`importing ${plural(imported, "note")}${notes.length ? ` (${notes.join(", ")})` : ""}`);
  }
  if (counts.reused) parts.push(`reusing ${counts.reused.toLocaleString()}`);
  if (counts.skipped) parts.push(`leaving out ${counts.skipped.toLocaleString()}`);
  const last = parts.pop()!;
  const text = parts.length ? `${parts.join(", ")} and ${last}` : last;
  return `${text[0].toUpperCase()}${text.slice(1)}.`;
}

/**
 * Restore notes from a library archive. Nothing is written until the user
 * confirms the preview. The import adds notes; it never overwrites or
 * deletes existing ones.
 */
export default function LibraryImportDialog({ open, onClose }: LibraryImportDialogProps) {
  return open ? <ImportDialog onClose={onClose} /> : null;
}

function ImportDialog({ onClose }: { onClose: () => void }) {
  const syncStatus = useAppStore((s) => s.syncStatus);
  const [phase, setPhase] = useState<Phase>({ name: "start" });
  // One value, so a plan never mixes one archive with another's preview.
  const [review, setReview] = useState<{
    analysis: ArchiveAnalysis;
    preview: ImportPreview;
  } | null>(null);
  const [choices, setChoices] = useState<Map<string, ImportChoice>>(new Map());
  // Trash is opt-in, as in export.
  const [includeTrash, setIncludeTrash] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // The current run. Only it may change the dialog.
  const controller = useRef<AbortController | null>(null);
  const firstButton = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const titleId = useId();
  const trashId = useId();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
    };
  }, []);

  useEffect(() => {
    firstButton.current?.focus();
  }, [phase.name]);

  /** Start a run, abandoning any earlier one. */
  const begin = useCallback(() => {
    controller.current?.abort();
    const run = new AbortController();
    controller.current = run;
    return run;
  }, []);
  const isCurrent = useCallback(
    (run: AbortController) => mounted.current && controller.current === run,
    [],
  );
  const finish = useCallback((run: AbortController) => {
    if (controller.current === run) controller.current = null;
  }, []);

  const busy = phase.name === "opening" || phase.name === "reading" || phase.name === "checking" || phase.name === "importing";
  const cancellable = phase.name !== "importing" || phase.cancellable;

  const close = useCallback(() => {
    controller.current?.abort();
    onClose();
  }, [onClose]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (controller.current && !controller.current.signal.aborted) {
        if (cancellable) controller.current.abort();
      } else if (!busy) close();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [busy, cancellable, close]);

  const fail = useCallback((run: AbortController, error: unknown, fallback: string) => {
    if (!isCurrent(run)) return;
    if (error instanceof LibraryImportError && error.kind === "cancelled") {
      setPhase({ name: "start" });
      setNotice(error.message);
      return;
    }
    setPhase({
      name: "error",
      message: error instanceof Error && error.message ? error.message : fallback,
      details: error instanceof LibraryImportError ? error.details : [],
    });
  }, [isCurrent]);

  const refreshPreview = useCallback(
    async (current: ArchiveAnalysis, abort: AbortController, before?: ImportPreview) => {
      setPhase({ name: "checking" });
      const next = await previewArchive(current, abort.signal);
      if (!isCurrent(abort)) return;
      if (abort.signal.aborted) throw cancelledImport();
      setReview({ analysis: current, preview: next });
      if (before) setChoices((previous) => keepChoices(previous, before, next));
      setPhase({ name: "review" });
    },
    [isCurrent],
  );

  const choose = useCallback(async () => {
    // Before the picker opens, so no second archive can be chosen meanwhile
    // and Cancel works while the picker is open or the file is being read.
    const run = begin();
    setNotice(null);
    setPhase({ name: "opening" });
    // Nothing from an earlier archive carries over, including its bodies.
    setReview(null);
    setChoices(new Map());
    setIncludeTrash(false);
    try {
      let picked;
      try {
        picked = await abortable(
          pickLibraryArchive(MAX_ARCHIVE_BYTES),
          run.signal,
          cancelledImport,
        );
      } catch (error) {
        if (error instanceof ArchiveTooLarge)
          throw new LibraryImportError(
            "format",
            `This file is larger than ${formatBytes(MAX_ARCHIVE_BYTES)}, the most one archive can hold. Nothing was imported.`,
          );
        return fail(run, error, "Couldn’t read this file. Check that it’s in your home folder and readable.");
      }
      if (!isCurrent(run)) return;
      if (run.signal.aborted) throw cancelledImport();
      if (!picked) return setPhase({ name: "start" });
      setPhase({ name: "reading", done: 0, total: 0 });
      const result = await analyzeArchive(picked.name, picked.bytes, {
        signal: run.signal,
        onProgress: (done, total) =>
          isCurrent(run) && setPhase({ name: "reading", done, total }),
      });
      if (!isCurrent(run)) return;
      if (run.signal.aborted) throw cancelledImport();
      await refreshPreview(result, run);
    } catch (error) {
      fail(run, error, "Couldn’t read this archive. Nothing was imported.");
    } finally {
      finish(run);
    }
  }, [begin, isCurrent, finish, fail, refreshPreview]);

  const plan = useMemo(
    () => (review ? buildPlan(review.analysis, review.preview, choices, includeTrash) : null),
    [review, choices, includeTrash],
  );

  const confirm = useCallback(async () => {
    if (!review || !plan || plan.undecided.length) return;
    const { analysis, preview } = review;
    const run = begin();
    setNotice(null);
    setPhase({ name: "importing", progress: { stage: "uploading", sentBytes: 0, totalBytes: 0 }, cancellable: true });
    try {
      const receipt = await runImport(analysis, preview, plan, {
        signal: run.signal,
        onProgress: (progress) =>
          isCurrent(run) &&
          setPhase((p) => (p.name === "importing" ? { ...p, progress } : p)),
        onCommitting: () =>
          isCurrent(run) &&
          setPhase((p) => (p.name === "importing" ? { ...p, cancellable: false } : p)),
      });
      // Refresh notes, Trash and links, even if the dialog closed meanwhile.
      // Drafts stay as they are.
      useAppStore.getState().bumpLibraryRevision();
      if (isCurrent(run)) setPhase({ name: "done", receipt });
    } catch (error) {
      const kind = error instanceof LibraryImportError ? error.kind : null;
      // The notes may be here, so show them if they are.
      if (kind === "unconfirmed") useAppStore.getState().bumpLibraryRevision();
      if (!isCurrent(run)) return;
      const details = error instanceof LibraryImportError ? error.details : [];
      const count = details.length;
      const known = analysis.candidates.some((c) => details.includes(c.id));
      // Both return to the review. Nothing is written until the user
      // confirms again.
      if (kind === "stale" || (kind === "unreadable" && known)) {
        setNotice(
          kind === "unreadable"
            ? `${plural(count, "note")} couldn’t be imported because ${count === 1 ? "its text is" : "their text is"} too complex to check for links. Nothing was imported yet. Review the rest and import again.`
            : count
              ? `${plural(count, "note")} changed since the preview. Nothing was imported. Review ${count === 1 ? "its" : "their"} choices and import again.`
              : "Another import finished since the preview. Nothing was imported. Review the choices and import again.",
        );
        const refresh = begin();
        try {
          await refreshPreview(
            kind === "unreadable" ? rejectUnreadable(analysis, details) : analysis,
            refresh,
            preview,
          );
        } catch (again) {
          fail(refresh, again, "Couldn’t check the archive again.");
        } finally {
          finish(refresh);
        }
        return;
      }
      fail(run, error, "The import failed. Nothing was imported.");
    } finally {
      finish(run);
    }
  }, [review, plan, begin, isCurrent, finish, refreshPreview, fail]);

  const button =
    "px-4 py-2 rounded-lg text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink-accent";
  const secondary = `${button} text-ink-text-tertiary hover:bg-ink-bg-secondary disabled:opacity-50`;
  const primary = `${button} bg-ink-accent hover:bg-ink-accent-hover text-white disabled:opacity-50`;
  const setChoice = useCallback(
    (id: string, choice: ImportChoice) =>
      setChoices((previous) => new Map(previous).set(id, choice)),
    [],
  );
  const setAll = useCallback(
    (ids: string[], choice: ImportChoice) =>
      setChoices((previous) => {
        const next = new Map(previous);
        for (const id of ids) next.set(id, choice);
        return next;
      }),
    [],
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={busy ? undefined : close} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-library-import
        className="relative bg-ink-bg-primary border border-ink-border-strong rounded-xl shadow-2xl p-6 max-w-xl w-full mx-4 max-h-[90vh] overflow-y-auto"
      >
        <h3 id={titleId} className="text-lg font-semibold text-ink-text-primary">
          Import library
        </h3>

        {notice && (
          <p role="status" data-import-notice className="mt-2 text-sm text-ink-text-secondary">
            {notice}
          </p>
        )}

        {phase.name === "start" && (
          <>
            <p className="mt-2 text-sm text-ink-text-muted">
              Add notes from an Inkleaf library archive (.zip). You’ll see what
              the archive contains and choose what to import before anything is
              saved. Existing notes are never changed or deleted.
            </p>
            <p className="mt-2 text-xs text-ink-text-muted" data-import-limits>
              Archives can hold up to {LIBRARY_ARCHIVE_LIMITS.maxNotes.toLocaleString()} notes
              and {formatBytes(LIBRARY_ARCHIVE_LIMITS.maxBodyBytes)} of Markdown, with at most{" "}
              {formatBytes(MAX_NOTE_BYTES)} per note.
            </p>
            <div className="mt-5 flex justify-end gap-3">
              <button onClick={close} className={secondary}>
                Cancel
              </button>
              <button ref={firstButton} onClick={() => void choose()} className={primary}>
                Choose archive…
              </button>
            </div>
          </>
        )}

        {(phase.name === "opening" || phase.name === "checking") && (
          <>
            <p role="status" className="mt-3 text-sm text-ink-text-muted">
              {phase.name === "opening" ? "Opening an archive…" : "Comparing with this library…"}
            </p>
            <div className="mt-5 flex justify-end">
              <button ref={firstButton} onClick={() => controller.current?.abort()} className={secondary}>
                Cancel
              </button>
            </div>
          </>
        )}

        {phase.name === "reading" && (
          <>
            <p role="status" className="mt-3 text-sm text-ink-text-muted">
              {phase.total
                ? `Checking ${phase.done.toLocaleString()} of ${plural(phase.total, "note")}…`
                : "Reading the archive…"}
            </p>
            <progress className="mt-3 w-full" aria-label="Reading progress" max={phase.total || 1} value={phase.done} />
            <div className="mt-5 flex justify-end">
              <button ref={firstButton} onClick={() => controller.current?.abort()} className={secondary}>
                Cancel
              </button>
            </div>
          </>
        )}

        {phase.name === "review" && review && plan && (
          <Review
            analysis={review.analysis}
            preview={review.preview}
            plan={plan}
            choices={choices}
            includeTrash={includeTrash}
            trashId={trashId}
            setIncludeTrash={setIncludeTrash}
            setChoice={setChoice}
            setAll={setAll}
            syncOnline={!!syncStatus?.online}
            footer={
              <div className="mt-5 flex justify-end gap-3">
                <button ref={firstButton} onClick={close} className={secondary}>
                  Cancel
                </button>
                <button
                  onClick={() => void confirm()}
                  disabled={plan.undecided.length > 0 || plan.entries.length === 0}
                  className={primary}
                  data-import-confirm
                >
                  {plan.counts.active + plan.counts.trash > 0
                    ? `Import ${plural(plan.counts.active + plan.counts.trash, "note")}`
                    : plan.entries.length > 0
                      ? "Record as imported"
                      : "Nothing to import"}
                </button>
              </div>
            }
          />
        )}

        {phase.name === "importing" && (
          <>
            <p role="status" className="mt-3 text-sm text-ink-text-muted">
              {phase.progress.stage === "committing"
                ? "Saving the imported notes…"
                : `Uploading ${formatBytes(phase.progress.sentBytes)} of ${formatBytes(phase.progress.totalBytes)}…`}
            </p>
            <progress
              className="mt-3 w-full"
              aria-label="Import progress"
              max={phase.progress.totalBytes || 1}
              value={phase.progress.sentBytes}
            />
            <div className="mt-5 flex justify-end">
              <button
                ref={firstButton}
                onClick={() => controller.current?.abort()}
                disabled={!phase.cancellable}
                className={secondary}
              >
                Cancel import
              </button>
            </div>
          </>
        )}

        {phase.name === "done" && (
          <>
            <p role="status" data-import-done className="mt-3 text-sm text-ink-text-secondary">
              {phase.receipt.counts.imported
                ? `Imported ${plural(phase.receipt.counts.imported, "note")}`
                : "No new notes imported"}
              {phase.receipt.counts.trash ? ` (${phase.receipt.counts.trash.toLocaleString()} in Trash)` : ""}
              {phase.receipt.counts.reused
                ? ` · reused ${plural(phase.receipt.counts.reused, "existing note")}`
                : ""}
              .
            </p>
            {phase.receipt.counts.placeholders > 0 && (
              <p className="mt-2 text-xs text-ink-text-muted">
                Links to {plural(phase.receipt.counts.placeholders, "note")} not in this
                import stay unresolved. You can repair them from the Links panel.
              </p>
            )}
            <div className="mt-5 flex justify-end">
              <button ref={firstButton} onClick={close} className={primary}>
                Done
              </button>
            </div>
          </>
        )}

        {phase.name === "error" && (
          <>
            <p role="alert" className="mt-3 text-sm text-ink-danger">
              {phase.message}
            </p>
            {phase.details.length > 0 && (
              <div data-import-issues>
                <PlainList
                  items={phase.details.map((text, i) => ({ id: String(i), text }))}
                  name="problems"
                  className="mt-2 max-h-40 space-y-1"
                >
                  {(issue) => issue.text}
                </PlainList>
              </div>
            )}
            <div className="mt-5 flex justify-end gap-3">
              <button onClick={close} className={secondary}>
                Close
              </button>
              <button
                ref={firstButton}
                onClick={() => {
                  setNotice(null);
                  setPhase({ name: "start" });
                }}
                className={primary}
              >
                Try again
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Review({
  analysis,
  preview,
  plan,
  choices,
  includeTrash,
  trashId,
  setIncludeTrash,
  setChoice,
  setAll,
  syncOnline,
  footer,
}: {
  analysis: ArchiveAnalysis;
  preview: ImportPreview;
  plan: ImportPlan;
  choices: Map<string, ImportChoice>;
  includeTrash: boolean;
  trashId: string;
  setIncludeTrash: (value: boolean) => void;
  setChoice: (id: string, choice: ImportChoice) => void;
  setAll: (ids: string[], choice: ImportChoice) => void;
  syncOnline: boolean;
  footer: React.ReactElement;
}) {
  const { candidates, rejected } = analysis;
  const { trashCount, exact, divergent, fresh, sameTitle } = useMemo(() => {
    const visible = candidates.filter((c) => includeTrash || c.deletedAt === null);
    const having = (status: string) =>
      visible.filter((c) => preview.results.get(c.id)!.status === status);
    const fresh = having("new");
    return {
      trashCount: candidates.filter((c) => c.deletedAt !== null).length,
      exact: having("exact"),
      divergent: having("divergent"),
      fresh,
      sameTitle: fresh.filter((c) => preview.results.get(c.id)!.sameTitle > 0),
    };
  }, [candidates, preview, includeTrash]);
  // What the archive holds, including notes that can't be imported.
  const held = [...candidates, ...rejected];
  const heldTrash = held.filter((n) => n.deletedAt !== null).length;
  // A note in Trash takes the ID too, but links to it don't work.
  const fills = plan.entries.filter(
    (e) => e.action === "import" && e.result.placeholder !== null && e.candidate.deletedAt === null,
  ).length;
  const choiceOf = (id: string) => choices.get(id) ?? defaultChoice(preview.results.get(id)!);
  const tally = (notes: typeof candidates, choice: ImportChoice) =>
    notes.filter((c) => choiceOf(c.id) === choice).length;
  const sameTitleImported = sameTitle.filter((c) => choiceOf(c.id) === "import");
  const copiesHere = exact.filter((c) => preview.results.get(c.id)!.match === "receipt").length;
  const label = (title: string) => title || "Untitled";
  const labels = useMemo(() => labelNotes(candidates), [candidates]);
  const lists = { labels, choiceOf, setChoice, setAll };

  return (
    <>
      <p data-import-summary className="mt-2 text-sm text-ink-text-muted">
        {analysis.fileName} holds {plural(held.length, "note")}:{" "}
        {plural(held.length - heldTrash, "active note")} and {heldTrash.toLocaleString()} in Trash.
      </p>
      <ul className="mt-2 text-sm text-ink-text-secondary space-y-0.5" data-import-counts>
        <li>New: {fresh.length.toLocaleString()}</li>
        <li>Already in this library, unchanged: {exact.length.toLocaleString()}</li>
        <li>Changed here or in the archive: {divergent.length.toLocaleString()}</li>
        <li>Same title as a different note here: {sameTitle.length.toLocaleString()}</li>
        <li>Notes with links to notes not imported: {plan.unresolved.length.toLocaleString()}</li>
        <li>Can’t be imported: {rejected.length.toLocaleString()}</li>
      </ul>

      {fills > 0 && (
        <p data-import-fills className="mt-2 text-xs text-ink-text-muted">
          An earlier import kept {fills === 1 ? "an ID" : "IDs"} for {fills.toLocaleString()} of these
          new notes. Any link that still uses {fills === 1 ? "it" : "one"} will work after this import.
        </p>
      )}

      {trashCount > 0 && (
        <label htmlFor={trashId} className="mt-3 flex items-start gap-2 text-sm text-ink-text-secondary">
          <input
            id={trashId}
            type="checkbox"
            className="mt-0.5"
            checked={includeTrash}
            onChange={(e) => setIncludeTrash(e.target.checked)}
          />
          <span>Import {plural(trashCount, "note")} from Trash (they stay in Trash)</span>
        </label>
      )}

      {fresh.length > 0 && (
        <details className="mt-4" data-import-new>
          <summary className="text-sm text-ink-text-secondary cursor-pointer">
            {plural(fresh.length, "new note")}: {describe([
              [tally(fresh, "import"), "to import"],
              [tally(fresh, "skip"), "left out"],
            ])}
          </summary>
          <ChoiceList notes={fresh} status="new" name="new notes" {...lists} />
        </details>
      )}

      {divergent.length > 0 && (
        <section className="mt-4" aria-label="Changed notes" data-import-divergent>
          <p className="text-sm text-ink-text-secondary">
            {divergent.length === 1
              ? "This note differs from the version in this library. Choose what to do with it."
              : `These ${divergent.length.toLocaleString()} notes differ from the versions in this library. Choose what to do with each.`}
          </p>
          <ChoiceList notes={divergent} status="divergent" name="changed notes" {...lists} />
        </section>
      )}

      {exact.length > 0 && (
        <details className="mt-4" data-import-exact>
          <summary className="text-sm text-ink-text-secondary cursor-pointer">
            {plural(exact.length, "note")} already here and unchanged: {describe([
              [tally(exact, "reuse"), "to reuse"],
              [tally(exact, "import"), "to copy"],
              [tally(exact, "skip"), "left out"],
            ])}
          </summary>
          {copiesHere > 0 && (
            <p className="mt-1 text-xs text-ink-text-muted">
              Reuse keeps an untouched copy from an earlier import for{" "}
              {plural(copiesHere, "note")}, even if the original here has changed.
            </p>
          )}
          <ChoiceList notes={exact} status="exact" name="unchanged notes" {...lists} />
        </details>
      )}

      {plan.reuseWarnings.length > 0 && (
        <div className="mt-3 text-xs text-ink-text-muted" data-import-reuse-warnings>
          <p>
            {plan.reuseWarnings.length === 1
              ? "1 reused note keeps its links. At least one leads"
              : `${plural(plan.reuseWarnings.length, "reused note")} keep their links. At least one in each leads`}{" "}
            to another version of a linked note than the one this import adds or reuses:
          </p>
          <PlainList
            items={plan.reuseWarnings.map((id) => ({ id }))}
            name="reused notes that link to another version"
          >
            {(w) => labels.get(w.id)!.name}
          </PlainList>
        </div>
      )}

      {plan.reuseBroken.length > 0 && (
        <div className="mt-3 text-xs text-ink-text-muted" data-import-reuse-broken>
          <p>
            {plan.reuseBroken.length === 1
              ? "1 reused note keeps a link that leads nowhere."
              : `${plural(plan.reuseBroken.length, "reused note")} keep links that lead nowhere.`}{" "}
            This import doesn’t change {plan.reuseBroken.length === 1 ? "it" : "them"}, even if it adds the
            linked note:
          </p>
          <PlainList
            items={plan.reuseBroken.map((id) => ({ id }))}
            name="reused notes with links that lead nowhere"
          >
            {(w) => labels.get(w.id)!.name}
          </PlainList>
        </div>
      )}

      {sameTitleImported.length > 0 && (
        <details className="mt-3" data-import-same-title>
          <summary className="text-xs text-ink-text-muted cursor-pointer">
            {plural(sameTitleImported.length, "new note")} {sameTitleImported.length === 1 ? "shares" : "share"} a
            title with a different note here. They import as separate notes.
          </summary>
          <PlainList items={sameTitleImported} name="notes sharing a title">
            {(c) => labels.get(c.id)!.name}
          </PlainList>
        </details>
      )}

      {plan.unresolved.length > 0 && (
        <details className="mt-3" data-import-unresolved>
          <summary className="text-xs text-ink-text-muted cursor-pointer">
            {plural(plan.unresolved.length, "note")} {plan.unresolved.length === 1 ? "links" : "link"} to notes that
            won’t be imported. Those links stay unresolved, never pointing to another note here.
          </summary>
          <PlainList items={plan.unresolved} name="notes with unresolved links">
            {(u) => `${labels.get(u.id)!.name}: ${plural(u.missing, "missing note")}`}
          </PlainList>
        </details>
      )}

      {rejected.length > 0 && (
        <div className="mt-3" data-import-rejected>
          <p className="text-xs text-ink-text-muted">
            {plural(rejected.length, "note")} can’t be imported and will be left out:
          </p>
          <PlainList items={rejected} name="notes that can’t be imported">
            {(r) => `${label(r.title)} ${r.reason}`}
          </PlainList>
        </div>
      )}

      <p className="mt-4 text-xs text-ink-text-muted" data-import-disclosure>
        Imported notes are saved on this device and sync to your configured Atlas
        database{syncOnline ? "" : " when it’s available"}. If an embedding provider is
        configured, Inkleaf requests embeddings for them, which may be billed by the
        provider. Nothing is saved until you import.
      </p>
      <p role="status" data-import-selection className="mt-2 text-sm text-ink-text-secondary">
        {describeSelection(plan)}
      </p>
      {plan.undecided.length > 0 && (
        <p role="status" className="mt-2 text-xs text-ink-danger">
          Choose Import as copy or Skip for {plural(plan.undecided.length, "changed note")}.
        </p>
      )}
      {footer}
    </>
  );
}
