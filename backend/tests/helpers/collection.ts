import { ObjectId, type Collection } from "mongodb";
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
class FakeCollection {
  docs = new Map<string, Doc>();
  beforeUpdate?: (filter: any) => void;
  findCount = 0;
  beforeDocumentRead?: () => void;
  beforeFindOne?: () => void;
  async findOne(filter: any): Promise<any> {
    this.beforeFindOne?.();
    const doc = this.docs.get(filter._id.toHexString());
    if (!doc) return null;
    if (
      filter.updatedAt &&
      doc.updatedAt.getTime() !== filter.updatedAt.getTime()
    )
      return null;
    return { ...doc };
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
    return { matchedCount: 1 };
  }
  async deleteOne(filter: any): Promise<any> {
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
    if (options.projection)
      docs = docs.map((d) => {
        const copy: any = { ...d };
        for (const [key, include] of Object.entries(options.projection))
          if (include === 0) delete copy[key];
        return copy;
      });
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
