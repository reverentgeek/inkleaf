// Match tags literally at a path boundary, including descendants. Apply the
// same filter to each retriever before fusion and to the highlight query.
export function activeNoteFilter(tags?: string[]) {
  if (!tags?.length) return { deletedAt: null };
  const patterns = tags.map((tag) => {
    const literal = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${literal}(?:/|$)`);
  });
  return { deletedAt: null, tags: { $in: patterns } };
}
