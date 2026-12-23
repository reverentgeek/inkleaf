// Implemented in plain JavaScript so Node tests can import it directly.
// A unified attacher: it returns rehype-highlight's shared transformer.
export function rehypeSharedHighlight(): (tree: unknown, file: unknown) => void;
