// Included only in the disposable desktop test bundle.
const send = (message) =>
  fetch("/__test/" + encodeURIComponent(message), { method: "POST" });
const query = (selector) => document.querySelector(selector);
async function until(description, condition) {
  const deadline = Date.now() + 8000;
  do {
    const value = await condition();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error(
    "Missing " + description + " — " + document.body.innerText.slice(-400),
  );
}
const button = (name) =>
  until(name, () =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === name,
    ),
  );
const status = (name) =>
  until(name, () => document.body.innerText.includes(name));
// Export the library through the listener the native File menu triggers.
// The runner answers each save dialog: cancel, a folder outside $HOME, an
// oversized library, a failing page, a cancelled export, a missing folder,
// then the real export over an existing archive.
async function exportLibrary() {
  await until("note list", () => query("[data-note-row]"));
  await window.__TAURI_INTERNALS__.invoke("plugin:event|emit", {
    event: "menu-export-library",
    payload: null,
  });
  const dialog = await until("export dialog", () =>
    query("[data-library-export]"),
  );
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
  const title = await until("title", () => query('[placeholder="Note title"]'));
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
    query('button[title^="Export note"]').click();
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
  if ((await (await send("phase")).text()) === "library") await exportLibrary();
  else await recoverDraft();
} catch (error) {
  await send(String(error));
}
