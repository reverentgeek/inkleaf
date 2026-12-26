import { ObjectId } from "mongodb";

export interface Note {
  _id?: ObjectId;
  title: string;
  markdown: string;
  tags: string[];
  notebookId: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
  embedding?: number[];
  historyVersion?: string;
  historyManagedAt?: Date;
}

// Wire shape of a note as the frontend consumes it (string _id, ISO dates).
// SQLite-backed responses use this directly; Mongo docs serialize identically.
export interface NoteDTO {
  _id: string;
  title: string;
  markdown: string;
  tags: string[];
  notebookId: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface SyncStatus {
  /** Whether an Atlas connection string is set. */
  configured: boolean;
  online: boolean;
  syncing: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
  pendingPush: number;
  pendingEmbeddings: number;
  revision: number;
}

export interface SearchExplanation {
  engine: "hybrid" | "atlas" | "local";
  contributions?: Array<{
    pipeline: "text" | "vector";
    rank: number;
    weight: number;
    contribution: number;
  }>;
}

export interface SearchResult {
  explanation?: SearchExplanation;
  _id: ObjectId | string;
  title: string;
  markdown: string;
  tags: string[];
  score: number;
  highlights: SearchHighlight[];
  // Which retrievers surfaced the note, when hybrid search answered. Empty for
  // text-only Atlas Search and local FTS5 results.
  matchedBy?: Array<"text" | "vector">;
}

export interface SearchHighlight {
  path: string;
  texts: Array<{ value: string; type: "hit" | "text" }>;
}

export interface SemanticResult {
  _id: ObjectId;
  title: string;
  markdown: string;
  tags: string[];
  score: number;
}

export interface AutocompleteResult {
  _id: ObjectId | string;
  title: string;
}
