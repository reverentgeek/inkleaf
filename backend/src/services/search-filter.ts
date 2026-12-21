export interface ModifiedRange {
  from?: Date;
  before?: Date;
}

// Match tags literally at a path boundary, including descendants. Apply the
// same filter to each retriever before fusion and to the highlight query.
export interface ActiveNoteFilter {
  deletedAt: null;
  tags?: { $in: RegExp[] };
  updatedAt?: { $gte?: Date; $lt?: Date };
}

export function activeNoteFilter(
  tags?: string[],
  dates?: ModifiedRange,
): ActiveNoteFilter {
  const filter: ActiveNoteFilter = { deletedAt: null };
  if (tags?.length) {
    const patterns = tags.map((tag) => {
      const literal = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`^${literal}(?:/|$)`);
    });
    filter.tags = { $in: patterns };
  }
  const updatedAt: { $gte?: Date; $lt?: Date } = {};
  if (dates?.from) updatedAt.$gte = dates.from;
  if (dates?.before) updatedAt.$lt = dates.before;
  if (Object.keys(updatedAt).length) filter.updatedAt = updatedAt;
  return filter;
}
