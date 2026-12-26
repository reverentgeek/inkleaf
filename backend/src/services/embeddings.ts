import OpenAI from "openai";
import { mayContainNoteLinkSyntax, projectNoteLinks } from "@inkleaf/note-links";
import { config } from "../config.js";

let openai: OpenAI | null = null;

function getOpenAIClient(): OpenAI | null {
  if (!config.openaiApiKey) return null;
  if (!openai) {
    openai = new OpenAI({ apiKey: config.openaiApiKey });
  }
  return openai;
}

/**
 * True when the configured provider has an API key. Hybrid search checks this
 * up front so it can fall back to text-only instead of paying for a doomed
 * embedding call on every keystroke.
 */
export function isEmbeddingConfigured(): boolean {
  return config.embeddingProvider === "voyage"
    ? Boolean(config.voyageApiKey)
    : Boolean(config.openaiApiKey);
}

const EMBEDDING_INPUT_CHARS = 8000;
// The parser is superlinear on giant paragraphs, and only the first 8,000
// characters are embedded, so project a bounded prefix of the body. Links
// shrink when projected, so a dense prefix may grow up to the maximum.
const PROJECTION_SOURCE_CHARS = 32_000;
const PROJECTION_SOURCE_MAX = 128_000;

// A prefix of at most `limit` characters that never ends inside a link token.
function boundedPrefix(markdown: string, limit: number): string {
  if (markdown.length <= limit) return markdown;
  const head = markdown.slice(0, limit);
  // Prefer a line boundary, which no link token crosses on one line.
  const line = head.lastIndexOf("\n");
  let cut = line >= limit / 4 ? line : head.length;
  if (cut === head.length) {
    // Inside a giant paragraph: never end inside a link token, which would
    // leave its raw destination as text. Drop a short tail that starts with
    // a bracket instead.
    const open = Math.max(head.lastIndexOf("["), head.lastIndexOf("<"));
    if (open >= 0 && cut - open <= 1100) cut = open;
  }
  return head.slice(0, cut);
}

/**
 * Body text as the provider should see it: note links become their authored
 * labels, so generated IDs and `inkleaf:` URLs are never sent. Code and
 * external links stay intact. Bodies without link syntax are unchanged, so
 * their embedding input matches 1.8.0 exactly.
 */
export function projectBodyForEmbedding(markdown: string): string {
  if (!mayContainNoteLinkSyntax(markdown)) return markdown;
  for (let limit = PROJECTION_SOURCE_CHARS; ; limit *= 2) {
    const source = boundedPrefix(markdown, limit);
    const projected = projectNoteLinks(source);
    if (
      source.length === markdown.length ||
      projected.length >= EMBEDDING_INPUT_CHARS ||
      limit >= PROJECTION_SOURCE_MAX
    )
      return projected;
  }
}

/**
 * The shared embedding input for sync, seeding and re-embedding. Derived only
 * from the note's own title, body and tags, never from other notes, so a
 * destination rename or a link index rebuild needs no new provider call.
 */
export function prepareTextForEmbedding(
  title: string,
  markdown: string,
  tags: string[],
): string {
  const parts = [title, projectBodyForEmbedding(markdown), tags.join(", ")];
  const combined = parts.filter(Boolean).join("\n\n");
  return combined.slice(0, EMBEDDING_INPUT_CHARS);
}

async function generateOpenAIEmbedding(text: string): Promise<number[] | null> {
  const client = getOpenAIClient();
  if (!client) {
    console.warn(
      "OpenAI API key not configured — skipping embedding generation",
    );
    return null;
  }

  const response = await client.embeddings.create({
    model: config.embeddingModel,
    input: text,
  });

  return response.data[0].embedding;
}

// MongoDB's Voyage AI embeddings endpoint. `inputType` should be "document" when
// embedding stored content and "query" when embedding a search query — Voyage
// tunes the vector differently for each.
async function generateVoyageEmbedding(
  text: string,
  inputType: "document" | "query",
): Promise<number[] | null> {
  if (!config.voyageApiKey) {
    console.warn(
      "VOYAGE_API_KEY not configured — skipping embedding generation",
    );
    return null;
  }

  const response = await fetch("https://ai.mongodb.com/v1/embeddings", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.voyageApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      input: [text],
      model: config.embeddingModel,
      input_type: inputType,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    // The status is logged where the message isn't.
    throw Object.assign(
      new Error(`Voyage embedding request failed: ${response.status} ${errorText}`),
      { status: response.status },
    );
  }

  const result = (await response.json()) as {
    data: { embedding: number[] }[];
  };
  return result.data[0].embedding;
}

/**
 * Generate an embedding for the given text using the configured provider.
 * `inputType` lets Voyage optimize document vs. query vectors; it is ignored by
 * OpenAI. Returns null when the provider's API key is missing so callers can
 * gracefully skip (the embedding_pending flag stays cleared and won't retry).
 */
export async function generateEmbedding(
  text: string,
  inputType: "document" | "query" = "document",
): Promise<number[] | null> {
  if (config.embeddingProvider === "voyage") {
    return generateVoyageEmbedding(text, inputType);
  }
  return generateOpenAIEmbedding(text);
}
