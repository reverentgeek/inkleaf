// Parses note links off the main thread for the Links panel. micromark is
// superlinear on giant paragraphs, so a large draft never blocks typing.
import { scanLinks } from "../lib/linkScan";

self.onmessage = (event: MessageEvent<{ id: number; text: string }>) => {
  const { id, text } = event.data;
  // The client times the job from here.
  self.postMessage({ id, started: true });
  try {
    self.postMessage({ id, result: scanLinks(text) });
  } catch {
    self.postMessage({ id, error: "scan-failed" });
  }
};
