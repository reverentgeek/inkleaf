import { BSON, ObjectId, type Collection, type Db } from "mongodb";
import type { Note } from "../../src/types/index.js";

type Doc = {
  _id: ObjectId;
  title?: string;
  markdown?: string;
  tags?: unknown;
  notebookId?: string;
  createdAt?: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
  embedding?: number[];
};
/** Apply a projection as MongoDB does: a list of fields to keep, or to drop. */
function project(doc: Doc, projection?: Record<string, unknown>): any {
  if (!projection) return { ...doc };
  const entries = Object.entries(projection);
  const keeps = entries.some(([key, include]) => include && key !== "_id");
  const copy: any = keeps ? { _id: doc._id } : { ...doc };
  for (const [key, include] of entries)
    if (!include) delete copy[key];
    else if (key in doc) copy[key] = (doc as any)[key];
  return copy;
}

class FakeCollection {
  docs = new Map<string, Doc>();
  beforeUpdate?: (filter: any) => void;
  findCount = 0;
  beforeDocumentRead?: () => void;
  beforeFindOne?: () => void;
  async findOne(filter: any, options: any = {}): Promise<any> {
    this.beforeFindOne?.();
    const doc = this.docs.get(filter._id.toHexString());
    if (!doc) return null;
    if (
      filter.updatedAt &&
      doc.updatedAt.getTime() !== filter.updatedAt.getTime()
    )
      return null;
    return project(doc, options.projection);
  }
  async updateOne(filter: any, update: any, options?: any): Promise<any> {
    this.beforeUpdate?.(filter);
    const id = filter._id.toHexString();
    let doc = this.docs.get(id);
    if (
      doc &&
      filter.updatedAt &&
      doc.updatedAt.getTime() !== filter.updatedAt.getTime()
    )
      return { matchedCount: 0 };
    if (doc && filter.deletedAt === null && doc.deletedAt)
      return { matchedCount: 0 };
    if (!doc && options?.upsert) {
      doc = { _id: filter._id, updatedAt: new Date(0) };
      this.docs.set(id, doc);
    }
    if (!doc) return { matchedCount: 0 };
    Object.assign(doc, update.$set);
    for (const key of Object.keys(update.$unset ?? {})) delete (doc as any)[key];
    return { matchedCount: 1 };
  }
  async deleteOne(filter: any): Promise<any> {
    const doc = this.docs.get(filter._id.toHexString());
    if (
      doc &&
      filter.updatedAt &&
      doc.updatedAt.getTime() !== filter.updatedAt.getTime()
    )
      return { deletedCount: 0 };
    return { deletedCount: Number(this.docs.delete(filter._id.toHexString())) };
  }
  find(filter: any = {}, options: any = {}): any {
    const documentRead = ++this.findCount > 1;
    const allowed = filter._id?.$in?.map((x: ObjectId) => x.toHexString());
    let docs = [...this.docs.values()].filter(
      (d) =>
        !filter._id ||
        (allowed
          ? allowed.includes(d._id.toHexString())
          : d._id.equals(filter._id)),
    );
    if (options.projection) docs = docs.map((d) => project(d, options.projection));
    return {
      toArray: async () => {
        if (documentRead) this.beforeDocumentRead?.();
        return docs;
      },
    };
  }
}
export const collection = () =>
  new FakeCollection() as unknown as Collection<Note>;

type Revision = { _id: string; noteId: ObjectId; updatedAt: Date } & Record<string, unknown>;

/** The queries revision sync and the device scenarios send to note_revisions. */
class FakeHistory {
  docs = new Map<string, Revision>();
  private select(filter: any): Revision[] {
    return [...this.docs.values()].filter(
      (d) =>
        (!filter.noteId || d.noteId.equals(filter.noteId)) &&
        (!filter.title || filter.title.test(d.title)) &&
        (typeof filter._id !== "string" || d._id === filter._id) &&
        (!filter._id?.$in || filter._id.$in.includes(d._id)) &&
        (!filter._id?.$nin || !filter._id.$nin.includes(d._id)),
    );
  }
  async createIndex() {
    return "index";
  }
  async countDocuments(filter: any = {}) {
    return this.select(filter).length;
  }
  async deleteMany(filter: any) {
    const found = this.select(filter);
    for (const d of found) this.docs.delete(d._id);
    return { deletedCount: found.length };
  }
  async updateOne(filter: any, update: any, options: any) {
    if (this.select(filter).length) return { matchedCount: 1 };
    if (options?.upsert) this.docs.set(filter._id, { ...filter, ...update.$setOnInsert });
    return { matchedCount: 0 };
  }
  find(filter: any) {
    let docs = this.select(filter);
    const cursor = {
      // Every caller sorts newest first, by _id when its order includes it.
      sort: () => {
        docs.sort((a, b) => +b.updatedAt - +a.updatedAt || (a._id < b._id ? 1 : -1));
        return cursor;
      },
      skip: (n: number) => ((docs = docs.slice(n)), cursor),
      limit: (n: number) => ((docs = docs.slice(0, n)), cursor),
      toArray: async () => docs,
      async *[Symbol.asyncIterator]() {
        yield* docs;
      },
    };
    return cursor;
  }
}

/**
 * An in-memory database around `notes` with revision history. Transactions
 * run alone and roll back when they throw. That checks what sync sends and
 * how it recovers, not MongoDB's own transaction, session or size rules.
 */
export function database(notes: Collection<Note>): Db {
  const heads = notes as unknown as FakeCollection;
  const history = new FakeHistory();
  const session = {
    withTransaction: async (run: () => Promise<unknown>) => {
      const saved = [
        [...heads.docs].map(([id, d]) => [id, { ...d }] as const),
        [...history.docs],
      ] as const;
      try {
        return await run();
      } catch (error) {
        heads.docs = new Map(saved[0]);
        history.docs = new Map(saved[1]);
        throw error;
      }
    },
  };
  return {
    collection: (name: string) => (name === "notes" ? heads : history),
    client: { withSession: (run: (s: unknown) => unknown) => run(session) },
  } as unknown as Db;
}

/** Size of a document as MongoDB stores it, against its 16 MiB limit. */
export const bsonSize = (doc: object) => BSON.calculateObjectSize(doc);
