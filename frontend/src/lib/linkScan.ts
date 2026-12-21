// Note-link scanning shared by the scan worker and its inline fallback.
// Results carry short excerpts that render every link as its label, so the
// Links panel never shows a raw `inkleaf:note/<id>`.
import { scanNoteLinks, mayContainNoteLinkSyntax } from "@inkleaf/note-links";
import type { LinkContext } from "../api/client";

export interface ScannedToken {
  kind: "bound" | "unbound" | "malformed";
  ordinal: number;
  start: number;
  end: number;
  label: string;
  targetId: string | null;
  /** Raw source of the token, for rechecks and malformed repair. */
  literal: string;
  reason: string | null;
  context: LinkContext;
}

export interface LinkScanResult {
  tokens: ScannedToken[];
}

const RADIUS = 48;
const LOOKAROUND = 400;
const collapse = (text: string) => text.replace(/\s+/g, " ");

interface Span {
  start: number;
  end: number;
  display: string;
}

// Renders text[from, to) with every span fully inside shown as its display
// text, dropping spans cut by an edge.
function render(text: string, from: number, to: number, spans: Span[]) {
  let out = "";
  let pos = from;
  for (const span of spans) {
    if (span.end <= from || span.start >= to) continue;
    if (span.start > pos) out += text.slice(pos, span.start);
    if (span.start >= from && span.end <= to) out += span.display;
    pos = Math.max(pos, Math.min(span.end, to));
  }
  if (pos < to) out += text.slice(pos, to);
  return collapse(out);
}

export function tokenContext(
  text: string,
  start: number,
  end: number,
  display: string,
  spans: Span[],
): LinkContext {
  let from = Math.max(0, start - LOOKAROUND);
  const nl = text.lastIndexOf("\n", start - 1);
  if (nl >= from) from = nl + 1;
  let to = Math.min(text.length, end + LOOKAROUND);
  const next = text.indexOf("\n", end);
  if (next >= 0 && next < to) to = next;
  let before = render(text, from, start, spans).trimStart();
  if (before.length > RADIUS) before = "…" + before.slice(-RADIUS).trimStart();
  let after = render(text, end, to, spans).trimEnd();
  if (after.length > RADIUS) after = after.slice(0, RADIUS).trimEnd() + "…";
  return { before, text: collapse(display), after };
}

export function scanLinks(text: string): LinkScanResult {
  if (!mayContainNoteLinkSyntax(text)) return { tokens: [] };
  const scan = scanNoteLinks(text);
  const spans: Span[] = [
    ...scan.occurrences.map((o) => ({ start: o.start, end: o.end, display: o.label })),
    ...scan.malformed.map((m) => ({ start: m.start, end: m.end, display: m.label })),
  ].sort((a, b) => a.start - b.start);
  const tokens: ScannedToken[] = [
    ...scan.occurrences.map((o) => ({
      kind: o.kind,
      ordinal: o.ordinal,
      start: o.start,
      end: o.end,
      label: o.label,
      targetId: o.targetId,
      literal: text.slice(o.start, o.end),
      reason: null,
      context: tokenContext(text, o.start, o.end, o.label, spans),
    })),
    ...scan.malformed.map((m, ordinal) => {
      const literal = text.slice(m.start, m.end);
      return {
        kind: "malformed" as const,
        ordinal,
        start: m.start,
        end: m.end,
        label: m.label,
        targetId: null,
        literal,
        reason: m.reason,
        // Malformed links show their raw source, which needs repair.
        context: tokenContext(text, m.start, m.end, literal, spans),
      };
    }),
  ].sort((a, b) => a.start - b.start);
  return { tokens };
}
