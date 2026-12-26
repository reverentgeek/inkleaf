// Included only in the disposable desktop test bundle.
const send = (message) =>
  fetch("/__test/" + encodeURIComponent(message), { method: "POST" });
// Record worker results, since inline fallback would hide a failed worker.
const workers = [];
window.Worker = class extends Worker {
  constructor(url, options) {
    super(url, options);
    const log = { url: String(url), results: 0, errors: 0 };
    workers.push(log);
    this.addEventListener("message", ({ data }) => {
      if (data?.result !== undefined) log.results++;
    });
    this.addEventListener("error", () => log.errors++);
  }
};
function assertScannedInWorker() {
  let evalAllowed = true;
  try {
    new Function("");
  } catch {
    evalAllowed = false;
  }
  if (evalAllowed) throw new Error("The app's CSP is not in force");
  const scans = workers.filter((w) => w.url.includes("scanWorker"));
  if (!scans.some((w) => w.results) || scans.some((w) => w.errors))
    throw new Error("Links were not scanned in a worker: " + JSON.stringify(workers));
  mark("scanned in worker: " + scans.map((w) => w.results).join());
}
const query = (selector) => document.querySelector(selector);
async function until(description, condition, timeout = 8000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await condition();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  // A busy main thread can overrun the deadline between checks.
  const value = await condition();
  if (value) return value;
  throw new Error(
    "Missing " + description + " — " + document.body.innerText.slice(-400),
  );
}
// The app renders a new title input for each note, so always act on the
// current one.
const TITLE = '[placeholder="Note title"]';
const liveTitle = {
  get value() {
    return query(TITLE)?.value;
  },
  focus: () => query(TITLE).focus(),
  select: () => query(TITLE).select(),
};
const button = (name) =>
  until(name, () =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === name,
    ),
  );
const status = (name) =>
  until(name, () => document.body.innerText.includes(name));
// Export the library by clicking the native File menu item.
// The runner answers each save dialog: cancel, a folder outside $HOME, an
// oversized library, a failing page, a cancelled export, a missing folder,
// then the real export over an existing archive.
async function exportLibrary() {
  await until("note list", () => query("[data-note-row]"));
  // The menu listener subscribes after mount and can lag behind the note
  // list, so click again until the dialog opens.
  const dialog = await until("export dialog", async () => {
    if (query("[data-library-export]")) return query("[data-library-export]");
    await window.__TAURI_INTERNALS__.invoke("desktop_test_click_menu", {
      menu: "File",
      item: "Export Library…",
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    return query("[data-library-export]");
  });
  const ask = async (command) => (await send(command)).text();
  const exportButton = () =>
    [...dialog.querySelectorAll("button")].find((b) =>
      /^Export \d+ notes$/.test(b.textContent.trim()),
    );
  const alertText = () => dialog.querySelector('[role="alert"]')?.textContent;
  const expectError = async (expected) => {
    (await until("export button", exportButton)).click();
    await until(expected, () => alertText()?.includes(expected));
    (await button("Try again")).click();
  };

  (await until("export button", exportButton)).click();
  await until("cancelled dialog", async () => (await ask("destinations")) === "6");
  await until("options after cancel", exportButton);
  await expectError("only in a folder inside your home folder");
  await expectError("larger than one archive supports");
  await expectError("Couldn’t read the saved library");

  (await until("export button", exportButton)).click();
  await until("held page", async () => (await ask("held")) === "yes");
  (await button("Cancel export")).click();
  await until("options after cancel", exportButton);
  await send("release");
  await until("temporary file removed", async () => (await ask("partial")) === "-1");

  await expectError("Couldn’t write the archive");

  const activeOnly = (await until("export button", exportButton)).textContent;
  dialog.querySelector('input[type="checkbox"]').click();
  // Wait for the count to include Trash before starting.
  const start = await until(
    "Trash count",
    () => exportButton()?.textContent !== activeOnly && exportButton(),
  );
  start.click();
  await until("native export", () => {
    if (alertText()) throw new Error("Export failed: " + alertText());
    return dialog
      .querySelector('[role="status"]')
      ?.textContent.startsWith("Exported");
  });
  await send("library");
}

// Restore the native export into an emptied library by clicking the native
// File menu item, then edit and save the largest note.
const marks = [];
const mark = (label) => {
  marks.push(label + "@" + Math.round(performance.now()));
  void send("mark:" + marks.at(-1));
};
async function importLibrary() {
  mark("start");
  await until("import button", () => query('button[aria-label="More actions"]'));
  // The listener subscribes after mount, and an empty library renders no
  // rows to wait for, so click again until the dialog opens.
  const dialog = await until("import dialog", async () => {
    if (query("[data-library-import]")) return query("[data-library-import]");
    await window.__TAURI_INTERNALS__.invoke("desktop_test_click_menu", {
      menu: "File",
      item: "Import Library…",
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    return query("[data-library-import]");
  });
  const failed = () => {
    const alert = dialog.querySelector('[role="alert"]');
    if (alert) throw new Error("Import failed: " + alert.textContent);
  };
  const alertText = () => dialog.querySelector('[role="alert"]')?.textContent;
  // A path the dialog didn't grant can't be read, and a file over the
  // archive limit is refused before reading.
  for (const expected of ["Couldn’t read this file", "larger than"]) {
    (await button("Choose archive…")).click();
    await until(expected, () => alertText()?.includes(expected), 30000);
    (await button("Try again")).click();
  }
  (await button("Choose archive…")).click();
  mark("chosen");
  const confirm = await until(
    "import review",
    () => (failed(), dialog.querySelector("[data-import-confirm]")),
    30000,
  );
  mark("review");
  assertScannedInWorker();
  // Trash is opt-in: the default count leaves it out until the box is ticked.
  const trash = dialog.querySelector('input[type="checkbox"]');
  if (!trash || trash.checked) throw new Error("Trash should be opt-in");
  const activeOnly = confirm.textContent;
  trash.click();
  await until("Trash count", () => confirm.textContent !== activeOnly);
  confirm.click();
  await until("imported", () => (failed(), dialog.querySelector("[data-import-done]")), 30000);
  mark("done");
  (await button("Done")).click();
  // Open each reference note in Preview and then Edit, setting the view
  // mode explicitly (the recovery phase persists Preview), and report the
  // open times. Then save a title edit, which sends the whole body: JSON for
  // "Almost full", the framed request for "Short paragraphs".
  const rowFor = (name) =>
    [...document.querySelectorAll("[data-note-row]")].find((el) =>
      el.textContent.includes(name),
    );
  // The next frame after layout. A hidden window draws no frames, so fall
  // back to a timer and say so in the log.
  let framed = true;
  const painted = () =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        framed = false;
        resolve();
      }, 2000);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve();
        }),
      );
    });
  const openIn = async (mode, name) => {
    // Start from a small note so the large one mounts fresh.
    const other = await until("small note", () =>
      [...document.querySelectorAll("[data-note-row]")].find(
        (el) => !el.textContent.includes("Almost full") && !el.textContent.includes("Short paragraphs"),
      ),
    );
    other.click();
    await until("title", () => query(TITLE));
    const title = liveTitle;
    await until("small note open", () => !title.value.includes(name), 30000);
    (await button(mode)).click();
    await painted();
    const row = await until(name, () => rowFor(name));
    const started = performance.now();
    row.click();
    const shown =
      mode === "Preview"
        ? // Both notes start with "orchard". Read only the first block: the
          // whole preview's text is megabytes long.
          () =>
            query("[data-pane=preview] .markdown-preview")
              ?.firstElementChild?.textContent.startsWith("orchard")
        : () => query(".cm-content")?.textContent.includes("orchard");
    // Generous: the runner reports and bounds the measured time.
    await until(name + " in " + mode, () => title.value === name && shown(), 300000);
    const rendered = performance.now();
    framed = true;
    await painted();
    const done = performance.now();
    const page = framed ? "" : ", no frame";
    // Without a frame, the time to render is the best measure available.
    const total = framed ? done - started : rendered - started;
    mark(
      `open ${name} in ${mode}: ${Math.round(total)} ms ` +
        `(render ${Math.round(rendered - started)} ms, paint ${Math.round(done - rendered)} ms, ` +
        `${document.visibilityState}${page})`,
    );
    return title;
  };
  for (const name of ["Almost full", "Short paragraphs"]) {
    await openIn("Preview", name);
    const title = await openIn("Edit", name);
    mark("opened " + name);
    title.focus();
    title.select();
    document.execCommand("insertText", false, name + " edited");
    await until(
      name + " saved",
      async () => (await (await send("large-saved:" + name)).text()) === "ready",
      60000,
    );
    mark("saved " + name);
  }
  await send("imported");
}

async function recoverDraft() {
  const rowFor = (name) =>
    [...document.querySelectorAll("[data-note-row]")].find((el) =>
      el.textContent.includes(name),
    );
  const row = await until(
    "note",
    () => rowFor("Desktop draft") ?? rowFor("Test original"),
  );
  row.click();
  await until("title", () => query(TITLE));
  const title = liveTitle;
  const getEditor = () => until("editor", () => query(".cm-content"));
  if (title.value === "Test original") {
    // Switch before the autosave timer fires. Confirm the first note was
    // saved independently and its title returns when selected again.
    title.focus();
    title.select();
    document.execCommand("insertText", false, "Before switch");
    rowFor("Switch target").click();
    await until("other note", () => title.value === "Switch target");
    await until(
      "previous note saved",
      async () => (await (await send("switched")).text()) === "ready",
    );
    rowFor("Before switch").click();
    await until("previous note", () => title.value === "Before switch");
    await send("stop");
    title.focus();
    title.select();
    document.execCommand("insertText", false, "Desktop draft");
    const editor = await getEditor();
    editor.focus();
    getSelection().selectAllChildren(editor);
    document.execCommand("insertText", false, "Edited offline");
    await until("edited body", () => editor.textContent === "Edited offline");
    (await button("Preview")).click();
    await until("draft preview", () =>
      query(".markdown-preview")?.textContent.includes("Edited offline"),
    );
    await status("Save failed");
    query('button[aria-label="More actions"]').click();
    (
      await until("export action", () =>
        [...document.querySelectorAll("[role=menuitem]")].find((item) =>
          item.textContent.startsWith("Export this note"),
        ),
      )
    ).click();
    // Wait for the native fs plugin to finish before simulating a crash.
    await until(
      "export",
      async () => (await (await send("export")).text()) === "ready",
    );
    await send("outage");
  } else {
    await status("Recovered draft");
    const editor = await getEditor();
    if (
      title.value !== "Desktop draft" ||
      editor.textContent !== "Edited offline"
    )
      throw new Error("Recovered draft lost edits");
    (await button("Retry")).click();
    await status("Saved locally");
    await send("recovery");
  }
}

try {
  if (!window.__TAURI_INTERNALS__) throw new Error("Expected a Tauri webview");
  const phase = await (await send("phase")).text();
  if (phase === "library") await exportLibrary();
  else if (phase === "imported") await importLibrary();
  else await recoverDraft();
} catch (error) {
  await send(String(error) + (marks.length ? " [" + marks.join(" ") + "]" : ""));
}
