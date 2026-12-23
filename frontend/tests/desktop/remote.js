// Included only in the disposable rehearsal bundle (native.mjs). Runs one
// command at a time for the runner, which owns every step and assertion.
const post = (path, body) =>
  fetch("/__test/" + path, { method: "POST", body: JSON.stringify(body ?? null) });
const label = (el) => (el.getAttribute("aria-label") || el.textContent).trim();
const operations = {
  invoke: ({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args),
  // Click the first enabled match in the open dialog, else in the page.
  click: ({ selector, text }) => {
    const scope = document.querySelector('[role="dialog"]') ?? document;
    const el = [...scope.querySelectorAll(selector)].find(
      (e) => !e.disabled && new RegExp(text).test(label(e)),
    );
    el?.click();
    return !!el;
  },
  // Cheap enough to poll while measuring.
  dialog: () => document.querySelector('[role="dialog"]')?.innerText.slice(0, 4000) ?? null,
  read: () => {
    const dialog = document.querySelector('[role="dialog"]');
    return {
      dialog: dialog?.innerText ?? null,
      alert: dialog?.querySelector('[role="alert"]')?.textContent ?? null,
      page: document.body.innerText.slice(0, 20000),
      title: document.querySelector('[placeholder="Note title"]')?.value ?? null,
    };
  },
};
for (;;) {
  const { id, op, args } = await (await post("next")).json();
  let reply;
  try {
    reply = { value: (await operations[op](args ?? {})) ?? null };
  } catch (error) {
    reply = { error: String(error?.message ?? error) };
  }
  await post("reply", { id, ...reply });
}
