// Shared shapes for note-link actions in the editor, preview and panel.

export type LinkTokenKind = "bound" | "unbound" | "malformed";

/** One link token in a source note, as it was observed. */
export interface LinkToken {
  /** The source note containing the token. */
  noteId: string;
  /** The whole text the token was observed in, to follow it through edits. */
  source: string;
  /** UTF-16 range in `source`. */
  start: number;
  end: number;
  /** The token's exact source, used to recheck before any edit. */
  literal: string;
  kind: LinkTokenKind;
  /** Display label: the authored text, never an ID. */
  label: string;
  /** Bound target, if any. */
  targetId: string | null;
  /** Found without parsing the whole note, so it may be inside code. */
  unverified?: boolean;
}

export type LinkProblem = "unbound" | "missing" | "trashed" | "malformed";

/** Opens the note picker to bind, repair or redirect one token. */
export interface LinkRequest {
  token: LinkToken;
  problem: LinkProblem | null;
  /** The author chose Create in the `[[` list, but it needs another look. */
  create?: boolean;
  /** Where "Leave unresolved" is remembered. Only the Links panel knows it. */
  dismissKey?: string;
}

/** Select an occurrence in a note's editor once that note is open. */
export interface RevealRequest {
  noteId: string;
  start: number;
  end: number;
  label: string;
  /** When set, only an occurrence bound to this note matches. */
  targetId: string | null;
  kind: LinkTokenKind | null;
  nonce: number;
}

export type TargetState = "active" | "trashed" | "missing" | "unknown";
