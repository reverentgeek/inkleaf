// Formats Markdown with Prettier and compares note links off the main
// thread. The editor still checks that nothing was typed meanwhile and
// refuses output that changes a link.
import { formatMarkdown } from "../lib/formatMarkdown";

self.onmessage = async (event: MessageEvent<{ id: number; text: string }>) => {
  const { id, text } = event.data;
  // The client times the job from here.
  self.postMessage({ id, started: true });
  try {
    self.postMessage({ id, result: await formatMarkdown(text) });
  } catch {
    self.postMessage({ id, error: "format-failed" });
  }
};
