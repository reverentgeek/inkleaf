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

// Vector Search supports exact $in values, but not the regexes used by
// $match for descendant tags. Resolve paths from this remote collection so
// newly synced tags do not depend on the local SQLite view of the library.
export async function vectorNoteFilter(
  tags: string[] | undefined,
  dates: ModifiedRange | undefined,
  distinctTags: (filter: ActiveNoteFilter) => Promise<unknown[]>,
) {
  const active = activeNoteFilter(tags, dates);
  const patterns = active.tags;
  // Unlike a normal MongoDB $match, vector equality to null does not
  // include missing fields. Older and seeded notes can omit deletedAt.
  const filter = {
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
    ...(active.updatedAt && { updatedAt: active.updatedAt }),
  };
  if (!patterns || !tags) return filter;

  // distinct returns *all* tags on each matching document, including
  // unrelated siblings. Only add literal matches and their descendants.
  const paths = new Set(tags);
  for (const path of await distinctTags(active)) {
    if (typeof path === "string" && patterns.$in.some((re) => re.test(path))) {
      paths.add(path);
    }
  }
  return { ...filter, tags: { $in: [...paths] } };
}
