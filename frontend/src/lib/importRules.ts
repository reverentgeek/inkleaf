// Why an import leaves one note out. Import applies these rules, and export
// uses the same ones to name the notes it archives that can't come back.
// Only cheap checks belong here: both run on the main thread.
import {
  IMPORT_MAX_TARGETS,
  MAX_NOTE_BYTES,
  MAX_NOTE_METADATA_BYTES,
  noteMetadataBytes,
  type LibraryManifestNote,
} from "@inkleaf/library-archive";
import {
  exceedsParseBound,
  exceedsParseMemory,
  mayContainBoundNoteLinks,
} from "@inkleaf/note-links";

export const TOO_COMPLEX = "has links, but its text is too complex to check them";
export const TOO_MANY_TARGETS = "links to too many notes";

/** Why an import refuses this note, or null. `text` is read only if needed. */
export function importRefusal(
  note: Pick<LibraryManifestNote, "bytes" | "title" | "tags" | "notebookId">,
  text: () => string,
): string | null {
  if (note.bytes > MAX_NOTE_BYTES)
    return `is larger than the ${MAX_NOTE_BYTES / 1024 / 1024} MB note limit`;
  if (noteMetadataBytes(note) > MAX_NOTE_METADATA_BYTES)
    return "has a title or tags too long to import";
  const markdown = text();
  if (!mayContainBoundNoteLinks(markdown)) return null;
  if (exceedsParseBound(markdown)) return "has links but a paragraph too long to check them";
  if (exceedsParseMemory(markdown)) return TOO_COMPLEX;
  return null;
}

/**
 * Whether the text names more notes than an import accepts links to. Counted
 * without parsing, so addresses in code samples count too: a note this flags
 * may still import, but one it doesn't flag never has too many targets.
 */
export function mayExceedTargets(markdown: string): boolean {
  if (!mayContainBoundNoteLinks(markdown)) return false;
  const targets = new Set<string>();
  for (const [, id] of markdown.matchAll(/inkleaf:note\/([0-9a-f]{24})/gi)) {
    targets.add(id.toLowerCase());
    if (targets.size > IMPORT_MAX_TARGETS) return true;
  }
  return false;
}
