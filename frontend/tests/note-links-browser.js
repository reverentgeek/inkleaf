// Browser entry for note-links.test.mjs. Vite bundles it with the app's own
// configuration, so the test exercises the same package resolution as the
// production webview build.
import { evaluateFixtures } from "@inkleaf/note-links/fixtures";

globalThis.inkleafNoteLinks = { evaluateFixtures };
