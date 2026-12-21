import * as prettier from "prettier/standalone";
import * as markdownPlugin from "prettier/plugins/markdown";
import { sameLinkOccurrences } from "@inkleaf/note-links";

export interface FormatResult {
  formatted: string;
  /** False when formatting would add, drop or retarget a note link. */
  sameLinks: boolean;
}

export async function formatMarkdown(text: string): Promise<FormatResult> {
  let formatted = await prettier.format(text, {
    parser: "markdown",
    plugins: [markdownPlugin],
    proseWrap: "preserve",
    tabWidth: 2,
  });
  // Remove the trailing newline Prettier adds.
  formatted = formatted.replace(/\n$/, "");
  return {
    formatted,
    sameLinks: formatted === text || sameLinkOccurrences(text, formatted),
  };
}
