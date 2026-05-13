/**
 * Power Apps Studio bridge.
 *
 * NOTE: this layer is intentionally fragile-by-design — the Studio DOM is
 * undocumented and changes. All selectors live here. When Microsoft ships a
 * change, this is the only file we should need to touch.
 *
 * The general flow:
 *   1. Find the control row in the tree view by its name.
 *   2. Click it to select (Studio updates its internal state).
 *   3. Write the new YAML to the system clipboard.
 *   4. Dispatch a paste event on a Studio-focused target.
 *
 * Steps 1, 3 are reliable. Steps 2 and 4 are empirical and need manual
 * verification against the live Studio DOM.
 */

import type { ServerMessage } from "./protocol.js";

export interface ApplyResult {
  ok: boolean;
  reason?: string;
}

export interface StudioCapabilities {
  canFindTree: boolean;
  canSelectApp: boolean;
  canTrustedInput: boolean;
  canReadClipboard: boolean;
}

export interface StudioAdapter {
  getCapabilities(): Promise<StudioCapabilities>;
  detectStudioState(): { isOpen: boolean; appName?: string };
  applyServerMessage(msg: ServerMessage): Promise<ApplyResult>;
  pullFullApp(): Promise<PullResult>;
  selectAppForCopy(): Promise<{ ok: boolean; source: string | null; warnings: string[] }>;
  readAppYamlFromClipboard(source: string): Promise<PullResult>;
  applyAppYaml(yaml: string): Promise<ApplyResult>;
}

const SELECTORS = {
  // The tree pane on the left. Studio typically uses a treegrid with
  // role="treeitem" rows. We try a few candidates.
  treeRoot: [
    '[data-test-id="left-rail-tree"]',
    '[role="tree"]',
    '[aria-label*="Tree" i]',
  ],
  // Each tree item; we filter further by visible name.
  treeItem: '[role="treeitem"]',
  // Some kind of canvas / formula bar where paste lands.
  pasteTarget: [
    '[data-test-id="canvas-app"]',
    '[data-test-id="formula-bar"]',
    "main",
  ],
};

function findTreeRoot(): Element | null {
  for (const sel of SELECTORS.treeRoot) {
    const el = document.querySelector(sel);
    if (el) {
      console.info(`[pavibe studio] tree root matched by selector: ${sel}`);
      return el;
    }
  }
  console.warn("[pavibe studio] no tree root selector matched any of:", SELECTORS.treeRoot);
  return null;
}

function findRowsInScope(scope: Element): HTMLElement[] {
  const roleRows = Array.from(
    scope.querySelectorAll<HTMLElement>(SELECTORS.treeItem),
  );
  if (roleRows.length > 0) return roleRows;

  // Current Power Apps Studio sometimes renders the visible tree as generic
  // Fluent rows without a role="tree" root. When roles are absent, fall back
  // to reasonably small clickable rows and exact text matching below.
  return Array.from(
    scope.querySelectorAll<HTMLElement>(
      'button, [role="button"], [data-testid], [data-test-id], [aria-label], div',
    ),
  ).filter((el) => {
    const text = (el.textContent ?? "").trim();
    const rect = el.getBoundingClientRect();
    return (
      text.length > 0 &&
      text.length < 120 &&
      rect.width > 20 &&
      rect.height > 10
    );
  });
}

function textOf(el: Element): string {
  return (el.textContent ?? "").trim().replace(/\s+/g, " ");
}

function findExactTextElement(scope: Element, text: string): HTMLElement | null {
  const all = Array.from(scope.querySelectorAll<HTMLElement>("*"));
  for (const el of all) {
    if (textOf(el) !== text) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    return el;
  }
  return null;
}

function closestClickableRow(el: HTMLElement): HTMLElement {
  let cur: HTMLElement | null = el;
  while (cur && cur !== document.body) {
    const role = cur.getAttribute("role") ?? "";
    const rect = cur.getBoundingClientRect();
    const text = textOf(cur);
    if (
      role === "treeitem" ||
      role === "button" ||
      cur.tabIndex >= 0 ||
      cur.hasAttribute("aria-selected") ||
      cur.hasAttribute("data-testid") ||
      cur.hasAttribute("data-test-id") ||
      (rect.width >= 80 && rect.height >= 24 && text.length < 80)
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return el;
}

function findControlRow(controlName: string): HTMLElement | null {
  const root = findTreeRoot();
  const scope: Element = root ?? document.body;
  const exact = findExactTextElement(scope, controlName);
  if (exact) {
    const row = closestClickableRow(exact);
    console.info(
      `[pavibe studio] exact text "${controlName}" matched <${exact.tagName.toLowerCase()}>; using <${row.tagName.toLowerCase()}> text=${JSON.stringify(textOf(row))}`,
    );
    return row;
  }

  const items = findRowsInScope(scope);
  console.info(
    `[pavibe studio] looking for "${controlName}" — found ${items.length} treeitems in scope (root=${root ? "yes" : "fallback to body"})`,
  );
  for (const item of items) {
    const name = controlNameFromRow(item);
    const text = (item.textContent ?? "").trim();
    if (
      name === controlName ||
      text === controlName ||
      text.startsWith(controlName + " ")
    ) {
      return item;
    }
  }
  // fallback: any element whose text exactly equals the control name.
  const all = scope.querySelectorAll<HTMLElement>("*");
  for (const el of all) {
    const t = (el.textContent ?? "").trim();
    if (t === controlName) {
      console.info(
        `[pavibe studio] fallback exact-text match: <${el.tagName.toLowerCase()}>`,
        el,
      );
      return el;
    }
  }
  console.warn(`[pavibe studio] no element found for "${controlName}"`);
  return null;
}

async function selectControl(
  path: string[],
): Promise<{ ok: false } | { ok: true; row: HTMLElement }> {
  let row: HTMLElement | null = null;
  for (const segment of path) {
    row = findControlRow(segment);
    if (!row) return { ok: false };
    row.scrollIntoView({ block: "nearest" });
    row.click();
    await sleep(60);
  }
  if (!row) return { ok: false };
  // Try to give the tree real focus, in case devtools or another window
  // has stolen it. focus({preventScroll:true}) is best-effort.
  try {
    row.focus({ preventScroll: true });
  } catch {
    /* noop */
  }
  return { ok: true, row };
}

async function writeClipboard(text: string): Promise<void> {
  // Strategy 1: navigator.clipboard.writeText. Best when document is focused.
  try {
    await navigator.clipboard.writeText(text);
    console.info("[pavibe studio] clipboard.writeText ok");
    return;
  } catch (err) {
    console.warn("[pavibe studio] clipboard.writeText failed, falling back", err);
  }
  // Strategy 2: textarea + execCommand('copy'). More tolerant of focus state.
  const ta = document.createElement("textarea");
  ta.value = text;
  Object.assign(ta.style, {
    position: "fixed",
    top: "0",
    left: "0",
    opacity: "0",
    pointerEvents: "none",
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.appendChild(ta);
  try {
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    if (!ok) throw new Error("execCommand('copy') returned false");
    console.info("[pavibe studio] execCommand copy ok");
  } finally {
    document.body.removeChild(ta);
  }
}

async function dispatchCtrlVOnly(target: HTMLElement): Promise<void> {
  target.focus();
  const opts = {
    key: "v",
    code: "KeyV",
    keyCode: 86,
    which: 86,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  } as const;
  target.dispatchEvent(new KeyboardEvent("keydown", opts));
  target.dispatchEvent(new KeyboardEvent("keyup", opts));
  console.info("[pavibe studio] dispatched Ctrl+V keydown/keyup (only)");
}

/**
 * Ask the background SW to dispatch a trusted Ctrl+V via chrome.debugger.
 * Returns whether the trusted path was used; caller falls back to synthetic
 * if false.
 */
async function tryTrustedCtrlV(): Promise<boolean> {
  try {
    const reply = (await chrome.runtime.sendMessage({
      kind: "pavibe:trusted_ctrl_v",
    })) as { ok: boolean; reason?: string } | undefined;
    if (reply?.ok) {
      console.info("[pavibe studio] trusted Ctrl+V via debugger ok");
      return true;
    }
    console.info(
      `[pavibe studio] trusted Ctrl+V unavailable (${reply?.reason ?? "no reply"})`,
    );
  } catch (err) {
    console.warn("[pavibe studio] trusted Ctrl+V request failed", err);
  }
  return false;
}

async function tryTrustedKey(
  key: string,
  code: string,
  vk: number,
): Promise<boolean> {
  try {
    const reply = (await chrome.runtime.sendMessage({
      kind: "pavibe:trusted_key",
      key,
      code,
      vk,
    })) as { ok: boolean; reason?: string } | undefined;
    if (reply?.ok) {
      console.info(`[pavibe studio] trusted ${key} via debugger ok`);
      return true;
    }
  } catch {
    /* sw might be off */
  }
  return false;
}

/**
 * Delete-first screen replacer. Because we always keep Studio's `Screen1`
 * as a safety sibling, deleting the original `<name>` before pasting is
 * always legal — and crucially avoids Studio suffixing every CHILD control
 * (`btnFoo_1`, `lblBar_1`, …) when the paste collides with names still
 * registered in the app.
 *
 *   - Original screen present + >=2 total screens → delete first, then
 *     paste → screen + children land with clean names.
 *   - Original absent (new screen) → just paste, expect clean name.
 *   - If paste still suffixes (Studio's session memory keeps the name
 *     reserved for a moment), fall back to rename `_N` → name.
 */
async function updateScreen(name: string, yaml: string): Promise<ApplyResult> {
  const suffixRe = new RegExp(`^${escapeRegExp(name)}_\\d+$`);

  // Pre-flight: delete any stale `<name>_N` left over from previous pushes.
  const preStale = listScreenNames().filter((n) => suffixRe.test(n));
  for (const stale of preStale) {
    const ok = await deleteScreenRow(stale);
    console.info(
      `[pavibe studio] pre-flight delete of stale "${stale}": ${ok ? "ok" : "failed"}`,
    );
  }

  // Delete-first: if the original exists and there's at least one OTHER
  // screen (Screen1 or any other), remove the original before pasting so
  // its child controls don't reserve their names against the new paste.
  let preBefore = listScreenNames();
  if (preBefore.includes(name) && preBefore.length >= 2) {
    const ok = await deleteScreenRow(name);
    console.info(
      `[pavibe studio] delete-first removed "${name}": ${ok ? "ok" : "failed"}`,
    );
    if (ok) {
      // Small settle so the next paste sees a clean tree.
      await sleep(150);
    }
  }

  const before = listScreenNames();
  console.info(
    `[pavibe studio] updateScreen("${name}") — screens before: [${before.join(", ")}]`,
  );

  const appRow =
    (findControlRow("App") as HTMLElement | null) ?? document.body;
  appRow.scrollIntoView({ block: "nearest" });
  try {
    appRow.focus({ preventScroll: true });
  } catch {
    /* noop */
  }
  appRow.click();
  await sleep(100);

  let clipboardOk = false;
  try {
    await writeClipboard(yaml);
    clipboardOk = true;
  } catch (err) {
    console.warn("[pavibe studio] clipboard write failed (continuing)", err);
  }

  // Try trusted Ctrl+V first (via chrome.debugger in the background SW).
  // Studio honors isTrusted=true events even when it ignores synthetic ones.
  const trusted = await tryTrustedCtrlV();
  if (!trusted) {
    await dispatchCtrlVOnly(appRow);
    await dispatchCtrlVOnly(document.body);
  }
  // Poll for the new screen rather than blind-waiting. Studio renders the
  // pasted screen in ~300–800 ms depending on template complexity.
  let after = listScreenNames();
  let added: string[] = after.filter((n) => !before.includes(n));
  for (let i = 0; i < 10 && added.length === 0; i++) {
    await sleep(120);
    after = listScreenNames();
    added = after.filter((n) => !before.includes(n));
  }
  console.info(
    `[pavibe studio] screens after paste: [${after.join(", ")}], added: [${added.join(", ")}]`,
  );

  if (added.length === 0) {
    return {
      ok: false,
      reason: `paste of "${name}" produced no new screen — open the Tree view and try again`,
    };
  }

  const exactCreated = added.includes(name);
  // Prefer the highest-suffix `_N` (Studio chooses the lowest available),
  // but any suffix that starts with `<name>_<digits>` is a candidate.
  const suffixed = added
    .filter((n) => suffixRe.test(n))
    .sort()
    .pop();

  if (exactCreated && !suffixed) {
    // Click the new screen so Studio's canvas navigates to it. Without
    // this, the canvas may still be showing the deleted original (delete-
    // first) or Screen1, hiding the just-pasted content from the user.
    await activateScreenRow(name);
    return {
      ok: true,
      reason: clipboardOk
        ? `screen "${name}" added`
        : `screen "${name}" added (clipboard fallback)`,
    };
  }

  if (!suffixed) {
    return {
      ok: true,
      reason: `paste added screens: ${added.join(", ")} (none exactly matched "${name}")`,
    };
  }

  // Studio suffixed. Delete the original (if any) and rename `_N` back.
  if (findControlRow(name)) {
    const deleteOk = await deleteScreenRow(name);
    console.info(
      `[pavibe studio] delete original "${name}" after paste: ${deleteOk ? "ok" : "failed"}`,
    );
    if (!deleteOk) {
      // Verify and retry once — focus may have moved during the click.
      await sleep(200);
      if (findControlRow(name)) {
        const retryOk = await deleteScreenRow(name);
        console.info(
          `[pavibe studio] delete retry for "${name}": ${retryOk ? "ok" : "failed"}`,
        );
      }
    }
  } else {
    console.info(
      `[pavibe studio] no original "${name}" to delete; suffix came from session memory`,
    );
  }

  // Sanity check: original must be gone before rename, otherwise rename
  // will land on a name conflict and Studio will suffix the rename.
  if (findControlRow(name)) {
    return {
      ok: false,
      reason: `could not delete original "${name}" — left as "${suffixed}". Delete the old screen manually and press F2 to rename "${suffixed}".`,
    };
  }

  const r = await renameRow(suffixed, name);
  if (!r.ok) {
    return {
      ok: false,
      reason: `pasted as "${suffixed}"; rename failed: ${r.reason}. Press F2 on it manually.`,
    };
  }
  // Verify rename actually took effect.
  await sleep(300);
  if (findControlRow(suffixed) && !findControlRow(name)) {
    return {
      ok: false,
      reason: `rename of "${suffixed}" → "${name}" reported ok but suffix is still in the tree. Studio may have rejected the new name (reserved/conflict).`,
    };
  }
  await activateScreenRow(name);
  return {
    ok: true,
    reason: `replaced "${name}" via paste-then-rename (was "${suffixed}")`,
  };
}

/**
 * Click a screen row in the tree so Studio's canvas navigates to / re-renders
 * it. Without this the canvas may keep showing the previously-selected
 * (and now-deleted) screen, hiding the freshly pasted content.
 */
async function activateScreenRow(name: string): Promise<void> {
  const row = findControlRow(name);
  if (!row) return;
  row.scrollIntoView({ block: "nearest" });
  try {
    row.focus({ preventScroll: true });
  } catch {
    /* noop */
  }
  row.click();
  await sleep(80);
  console.info(`[pavibe studio] activated screen row "${name}"`);
}

/**
 * Wipe every Studio screen whose name is not in `keepScreens`. Called once
 * by the daemon before a push batch so each subsequent `update_screen`
 * paste lands in a clean tree (no name collisions on the screen or its
 * children). Returns an ApplyResult with how many it removed.
 */
async function cleanScreensExcept(keepScreens: string[]): Promise<ApplyResult> {
  const keep = new Set(keepScreens);
  const all = listScreenNames();
  const toDelete = all.filter((n) => !keep.has(n));
  console.info(
    `[pavibe studio] clean_screens: keeping [${[...keep].join(", ")}], deleting [${toDelete.join(", ")}]`,
  );
  const failed: string[] = [];
  for (const target of toDelete) {
    const ok = await deleteScreenRow(target);
    if (!ok) failed.push(target);
  }
  if (failed.length > 0) {
    return {
      ok: false,
      reason: `clean_screens left ${failed.length} undeleted: [${failed.join(", ")}]`,
    };
  }
  return {
    ok: true,
    reason: `cleaned ${toDelete.length} screen(s)`,
  };
}

/**
 * Delete a screen row by driving Studio's kebab "..." → Delete menu — that
 * is the only flow Studio actually honours for screen deletion (the Delete
 * keystroke is a no-op on screen rows in the modern tree). Returns whether
 * the row is gone after the click. Falls back to the keystroke path if the
 * kebab menu cannot be opened.
 */
async function deleteScreenRow(targetName: string): Promise<boolean> {
  if (!findControlRow(targetName)) return true;

  const menuOpened = await openRowContextMenu(targetName);
  if (menuOpened) {
    const clicked = await clickContextMenuItem("Delete");
    if (clicked) {
      console.info(`[pavibe studio] clicked '...' → Delete on "${targetName}"`);
      // Poll for the row to disappear. Studio's tree usually removes it
      // within 1–2 frames, but bigger screens with templates can take more.
      for (let i = 0; i < 12; i++) {
        await sleep(60);
        if (!findControlRow(targetName)) return true;
      }
      return false;
    }
    console.warn(
      `[pavibe studio] context menu opened for "${targetName}" but no 'Delete' item found`,
    );
    closeAnyContextMenu();
  }

  // Last-resort keyboard fallback. Rarely works for screens but cheap to try.
  const row = findControlRow(targetName);
  if (!row) return true;
  row.scrollIntoView({ block: "nearest" });
  try {
    row.focus({ preventScroll: true });
  } catch {
    /* noop */
  }
  row.click();
  await sleep(180);
  await dispatchDelete(row);
  await sleep(500);
  return !findControlRow(targetName);
}

async function dispatchPaste(target: HTMLElement, yaml: string): Promise<boolean> {
  // Studio often re-reads the system clipboard on Ctrl+V, but it also has
  // paste-event listeners. We try both strategies.
  target.focus();
  // Strategy 1: synthetic ClipboardEvent with YAML embedded directly in
  // DataTransfer. Doesn't need the system clipboard or document focus.
  try {
    const dt = new DataTransfer();
    dt.setData("text/plain", yaml);
    const event = new ClipboardEvent("paste", {
      clipboardData: dt,
      bubbles: true,
      cancelable: true,
    });
    const accepted = target.dispatchEvent(event);
    console.info(
      `[pavibe studio] dispatched synthetic paste event (cancelable accepted=${accepted})`,
    );
  } catch (err) {
    console.warn("[pavibe studio] could not dispatch synthetic paste", err);
  }
  // Strategy 2: simulate Ctrl+V. Requires the system clipboard to hold the
  // YAML — we attempted writeClipboard separately.
  const kbd = new KeyboardEvent("keydown", {
    key: "v",
    code: "KeyV",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(kbd);
  console.info("[pavibe studio] dispatched Ctrl+V keydown");
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function dispatchDelete(row: HTMLElement): Promise<void> {
  // Try trusted Delete first (works even if Studio filters isTrusted=false).
  if (await tryTrustedKey("Delete", "Delete", 46)) return;
  const opts = {
    key: "Delete",
    code: "Delete",
    keyCode: 46,
    which: 46,
    bubbles: true,
    cancelable: true,
  } as const;
  row.dispatchEvent(new KeyboardEvent("keydown", opts));
  row.dispatchEvent(new KeyboardEvent("keyup", opts));
  console.info("[pavibe studio] dispatched Delete keydown/keyup (synthetic)");
}

/**
 * Find the kebab "..." button associated with a tree row. Studio renders it
 * as a sibling/child button — visible on hover/selection — with aria-label
 * containing "more"/"actions" or a "More" data-icon-name. Walks up the row's
 * ancestry looking inside each container for a matching button.
 */
function findKebabButton(row: HTMLElement): HTMLElement | null {
  let container: HTMLElement | null = row;
  for (let depth = 0; depth < 8 && container; depth++) {
    const buttons = container.querySelectorAll<HTMLElement>(
      'button, [role="button"], [role="menuitem"]',
    );
    for (const btn of buttons) {
      const aria = (btn.getAttribute("aria-label") ?? "").toLowerCase();
      const dataIcon = (btn.getAttribute("data-icon-name") ?? "").toLowerCase();
      const title = (btn.getAttribute("title") ?? "").toLowerCase();
      const text = (btn.textContent ?? "").trim();
      if (
        aria.includes("more") ||
        aria.includes("actions") ||
        aria.includes("options") ||
        title.includes("more") ||
        dataIcon === "more" ||
        dataIcon === "morevertical" ||
        dataIcon === "moreverticalcommand" ||
        text === "…" ||
        text === "..." ||
        text === "⋯"
      ) {
        return btn;
      }
    }
    container = container.parentElement;
  }
  return null;
}

/** Hover the row so Fluent's hover-shown buttons (the kebab) become visible. */
function hover(el: HTMLElement): void {
  for (const type of ["mouseenter", "mouseover", "mousemove", "pointerover"]) {
    el.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, view: window }),
    );
  }
}

/**
 * Open the kebab `...` menu for a given screen row and return whether the
 * menu actually opened (by checking for an [role="menu"] in the DOM).
 */
async function openRowContextMenu(rowName: string): Promise<boolean> {
  const row = findControlRow(rowName);
  if (!row) return false;
  row.scrollIntoView({ block: "nearest" });
  try {
    row.focus({ preventScroll: true });
  } catch {
    /* noop */
  }
  row.click();
  hover(row);
  await sleep(90);

  const kebab = findKebabButton(row);
  if (!kebab) {
    console.warn(`[pavibe studio] no kebab button near row "${rowName}"`);
    return false;
  }
  hover(kebab);
  kebab.click();
  // Wait for the menu to render — usually appears within 1–2 frames.
  for (let i = 0; i < 10; i++) {
    await sleep(45);
    if (document.querySelector('[role="menu"], [role="menubar"]')) return true;
  }
  return false;
}

/**
 * Click an item by visible text inside an open Fluent context menu.
 * Returns whether a click happened.
 */
async function clickContextMenuItem(text: string): Promise<boolean> {
  const menus = Array.from(
    document.querySelectorAll('[role="menu"], [role="menubar"]'),
  );
  for (const menu of menus) {
    const items = menu.querySelectorAll<HTMLElement>('[role="menuitem"]');
    for (const item of items) {
      const t = (item.textContent ?? "").trim();
      if (t === text || t.startsWith(text + " ")) {
        item.click();
        return true;
      }
    }
  }
  // Fallback: any clickable inside a Callout-shaped popup whose text matches.
  const popups = document.querySelectorAll(
    '[class*="Callout" i], [class*="ContextualMenu" i], [class*="ms-Layer" i]',
  );
  for (const popup of popups) {
    const all = popup.querySelectorAll<HTMLElement>("*");
    for (const el of all) {
      if ((el.textContent ?? "").trim() === text) {
        let clickTarget: HTMLElement = el;
        let walker: HTMLElement | null = el;
        for (let i = 0; i < 6 && walker; i++) {
          if (
            walker.tagName === "BUTTON" ||
            walker.getAttribute("role") === "menuitem" ||
            walker.getAttribute("role") === "button"
          ) {
            clickTarget = walker;
            break;
          }
          walker = walker.parentElement;
        }
        clickTarget.click();
        return true;
      }
    }
  }
  return false;
}

/**
 * Close any open Fluent context menu by clicking on the document body.
 */
function closeAnyContextMenu(): void {
  document.body.click();
}

async function renameRow(
  fromName: string,
  toName: string,
): Promise<{ ok: boolean; reason?: string }> {
  await sleep(200);
  if (!findControlRow(fromName)) {
    return { ok: false, reason: `could not find "${fromName}"` };
  }

  // Prefer the kebab "..." → Rename path; Studio's tree responds reliably
  // to that. F2 keystroke is a fallback for older builds / focus quirks.
  let openedViaMenu = false;
  if (await openRowContextMenu(fromName)) {
    if (await clickContextMenuItem("Rename")) {
      console.info(`[pavibe studio] clicked '...' → Rename on "${fromName}"`);
      openedViaMenu = true;
    } else {
      console.warn(
        `[pavibe studio] no 'Rename' item in context menu for "${fromName}"`,
      );
      closeAnyContextMenu();
    }
  }

  if (!openedViaMenu) {
    const row = findControlRow(fromName);
    if (!row) return { ok: false, reason: `could not find "${fromName}"` };
    row.scrollIntoView({ block: "nearest" });
    try {
      row.focus({ preventScroll: true });
    } catch {
      /* noop */
    }
    row.click();
    await sleep(80);
    if (!(await tryTrustedKey("F2", "F2", 113))) {
      row.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F2",
          code: "F2",
          keyCode: 113,
          which: 113,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  }
  // Poll for the rename editor to focus rather than blind-waiting.
  let editor: HTMLInputElement | HTMLTextAreaElement | HTMLElement | null = null;
  for (let i = 0; i < 10; i++) {
    await sleep(50);
    if (
      document.activeElement instanceof HTMLInputElement ||
      document.activeElement instanceof HTMLTextAreaElement
    ) {
      editor = document.activeElement;
      break;
    }
    const focused = document.querySelector<HTMLElement>(
      'input:focus, textarea:focus, [contenteditable="true"]:focus',
    );
    if (focused) {
      editor = focused;
      break;
    }
  }
  if (!editor) return { ok: false, reason: "no rename editor focused" };

  if (editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement) {
    editor.value = toName;
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: toName }));
  } else {
    editor.textContent = toName;
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: toName }));
  }
  await sleep(80);
  const enter = {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
  } as const;
  editor.dispatchEvent(new KeyboardEvent("keydown", enter));
  editor.dispatchEvent(new KeyboardEvent("keyup", enter));
  await sleep(200);
  console.info(`[pavibe studio] renamed "${fromName}" -> "${toName}"`);
  return { ok: true };
}

/**
 * The content script runs in every frame on `*.powerapps.com` (see
 * manifest.json `all_frames: true`). Only the editor iframe actually
 * contains Studio's tree — the top frame is the maker portal chrome with
 * unrelated navigation. We bail out of tree-driving ops in frames without
 * `[role="tree"]` so the background's `applyToAllFrames` only acts in the
 * frame that owns the canvas (and so the trusted Ctrl+V doesn't fire
 * twice).
 */
function isStudioFrame(): boolean {
  return findTreeRoot() !== null;
}

export async function applyServerMessage(
  msg: ServerMessage,
): Promise<ApplyResult> {
  // Tree-driving ops need to be in the Studio frame. Status / non-tree ops
  // pass through.
  const needsTree =
    msg.op === "clean_screens" ||
    msg.op === "update_control" ||
    msg.op === "update_screen" ||
    msg.op === "remove_control";
  if (needsTree && !isStudioFrame()) {
    return {
      ok: false,
      reason: "this frame has no Studio tree (the editor iframe owns it)",
    };
  }
  switch (msg.op) {
    case "push_app":
      return applyAppYaml(msg.yaml);
    case "clean_screens":
      return cleanScreensExcept(msg.keepScreens);
    case "update_control": {
      const sel = await selectControl(msg.path);
      if (!sel.ok) {
        return {
          ok: false,
          reason: `could not find control: ${msg.path.join(".")}`,
        };
      }
      // Studio's paste always creates a new sibling with `_1` suffix. To
      // achieve replace semantics, delete the original first so paste
      // recreates it with the original name.
      await dispatchDelete(sel.row);
      await sleep(300);

      // Select the parent (screen for top-level, parent control for nested)
      // so paste lands in the same scope where the original was.
      const parentName =
        msg.path.length > 1
          ? msg.path[msg.path.length - 2]!
          : msg.screen;
      const parentRow = findControlRow(parentName);
      if (parentRow) {
        parentRow.click();
        await sleep(120);
        console.info(
          `[pavibe studio] selected parent "${parentName}" for paste target`,
        );
      } else {
        console.warn(
          `[pavibe studio] could not find parent "${parentName}" — paste may land at wrong scope`,
        );
      }

      // Best-effort clipboard write (Studio's Ctrl+V handler may read it).
      let clipboardOk = false;
      try {
        await writeClipboard(msg.yaml);
        clipboardOk = true;
      } catch (err) {
        console.warn("[pavibe studio] clipboard write failed (continuing)", err);
      }
      const pasteTarget = parentRow ?? document.body;
      await dispatchPaste(pasteTarget as HTMLElement, msg.yaml);
      return {
        ok: true,
        reason: clipboardOk ? undefined : "synthetic paste only (clipboard unavailable)",
      };
    }
    case "update_screen":
      return updateScreen(msg.screen, msg.yaml);
    case "remove_control": {
      const sel = await selectControl(msg.path);
      if (!sel.ok) {
        return { ok: false, reason: `control not found: ${msg.path.join(".")}` };
      }
      const evt = new KeyboardEvent("keydown", {
        key: "Delete",
        code: "Delete",
        bubbles: true,
        cancelable: true,
      });
      sel.row.dispatchEvent(evt);
      return { ok: true };
    }
    default:
      return { ok: false, reason: `unsupported op: ${(msg as { op: string }).op}` };
  }
}

/**
 * Reverse sync support: identify the currently-selected control row, walk
 * its ancestors to build a (screen, path) pair, and capture the control's
 * YAML by simulating Ctrl+C and reading the clipboard.
 */

function controlNameFromRow(row: HTMLElement): string | null {
  // Studio rows have icon + name + (optional decorations). Take the first
  // non-empty text node child, or fall back to first whitespace token.
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const t = (walker.currentNode.nodeValue ?? "").trim();
    if (t.length > 0) return t.split(/\s+/)[0] ?? t;
  }
  const txt = (row.textContent ?? "").trim();
  return txt.length > 0 ? (txt.split(/\s+/)[0] ?? null) : null;
}

function getAriaLevel(row: HTMLElement): number {
  const v = row.getAttribute("aria-level");
  return v ? Number(v) : 0;
}

export interface ControlLocation {
  screen: string;
  path: string[];
}

export function locationOfRow(row: HTMLElement): ControlLocation | null {
  const root = findTreeRoot();
  const items = Array.from(
    (root ?? document.body).querySelectorAll<HTMLElement>(SELECTORS.treeItem),
  );
  const idx = items.indexOf(row);
  if (idx < 0) return null;
  const selfLevel = getAriaLevel(row);
  if (selfLevel < 1) return null;
  const ownName = controlNameFromRow(row);
  if (!ownName) return null;

  const ancestors: string[] = [];
  let currentLevel = selfLevel;
  for (let i = idx - 1; i >= 0 && currentLevel > 1; i--) {
    const item = items[i]!;
    const lvl = getAriaLevel(item);
    if (lvl > 0 && lvl < currentLevel) {
      const name = controlNameFromRow(item);
      if (name) ancestors.unshift(name);
      currentLevel = lvl;
    }
  }
  if (ancestors.length === 0) return null;
  const screen = ancestors[0]!;
  const path = [...ancestors.slice(1), ownName];
  return { screen, path };
}

export function findSelectedRow(): HTMLElement | null {
  const root = findTreeRoot() ?? document.body;
  return (
    root.querySelector<HTMLElement>('[role="treeitem"][aria-selected="true"]') ||
    root.querySelector<HTMLElement>('[role="treeitem"].selected') ||
    null
  );
}

export interface CapturedControl {
  location: ControlLocation;
  yaml: string;
}

export async function captureControl(
  row: HTMLElement,
): Promise<CapturedControl | { error: string }> {
  const location = locationOfRow(row);
  if (!location) return { error: "could not locate row in tree" };

  // Make sure the row has focus; otherwise Ctrl+C likely no-ops.
  try {
    row.focus({ preventScroll: true });
  } catch {
    /* noop */
  }
  row.click();
  await sleep(40);

  const opts = {
    key: "c",
    code: "KeyC",
    keyCode: 67,
    which: 67,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  } as const;
  row.dispatchEvent(new KeyboardEvent("keydown", opts));
  row.dispatchEvent(new KeyboardEvent("keyup", opts));
  await sleep(120);

  let text: string;
  try {
    text = await navigator.clipboard.readText();
  } catch (err) {
    return { error: `clipboard read failed: ${(err as Error).message}` };
  }
  // Validate it looks like our YAML for the right control: starts with
  // `- <name>:` or contains a single-key map naming this control.
  const expectedName = location.path[location.path.length - 1]!;
  const namePattern = new RegExp(`^[\\s-]*${escapeRegExp(expectedName)}\\s*:`, "m");
  if (!namePattern.test(text)) {
    return {
      error: `clipboard does not contain expected control "${expectedName}"`,
    };
  }
  return { location, yaml: text };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-app pull. Selecting Studio's "App" tree node and copying produces
 * the full app YAML in one shot — every Screens, ComponentDefinitions, etc.
 * We simulate that path: find the App row, click + Ctrl+C, read clipboard.
 * The daemon parses the result and splits into per-screen files.
 */
export interface PullResult {
  ok: boolean;
  yaml: string | null;
  source: string | null;
  warnings: string[];
}

const APP_ROW_NAMES = ["App"];

export async function pullFullApp(): Promise<PullResult> {
  const warnings: string[] = [];
  const existing = await readClipboardText();
  if ("text" in existing && looksLikeFullAppYaml(existing.text)) {
    console.info(
      `[pavibe pull] using existing clipboard App YAML (${existing.text.length} chars)`,
    );
    return { ok: true, yaml: existing.text, source: "clipboard", warnings };
  }
  if ("error" in existing) {
    warnings.push(`initial clipboard read failed: ${existing.error}`);
  } else if (existing.text) {
    warnings.push(
      `initial clipboard was not App YAML: ${previewClipboard(existing.text)}`,
    );
  }

  const root = findTreeRoot();
  if (!root) {
    warnings.push("tree root selector not found; searching whole document");
  }
  const scope = root ?? document.body;
  let appRow: HTMLElement | null = null;
  const exactApp = findExactTextElement(scope, "App");
  if (exactApp) {
    appRow = closestClickableRow(exactApp);
    console.info(
      `[pavibe pull] exact App text matched <${exactApp.tagName.toLowerCase()}>; using row <${appRow.tagName.toLowerCase()}> text=${JSON.stringify(textOf(appRow))}`,
    );
  }
  const items = findRowsInScope(scope);
  console.info(
    `[pavibe pull] scan root=${root ? "yes" : "document"} rows=${items.length} sample=${sampleRows(items)}`,
  );

  // Strategy 1: find a row literally named "App".
  if (!appRow) {
    for (const item of items) {
      const name = controlNameFromRow(item);
      const text = textOf(item);
      if ((name && APP_ROW_NAMES.includes(name)) || APP_ROW_NAMES.includes(text)) {
        appRow = item;
        break;
      }
    }
  }
  // Strategy 2: fall back to the first top-level row (lowest aria-level).
  let usedFallback = false;
  if (!appRow) {
    let minLevel = Infinity;
    for (const item of items) {
      const lvl = getAriaLevel(item);
      if (lvl > 0 && lvl < minLevel) minLevel = lvl;
    }
    if (isFinite(minLevel)) {
      appRow = items.find((it) => getAriaLevel(it) === minLevel) ?? null;
      usedFallback = true;
    }
  }
  if (!appRow) {
    return {
      ok: false,
      yaml: null,
      source: null,
      warnings: [
        ...warnings,
        `could not locate 'App' row; scanned ${items.length} rows; sample=${sampleRows(items)}`,
      ],
    };
  }

  const sourceName = controlNameFromRow(appRow) ?? "<unknown>";
  console.info(
    `[pavibe pull] capturing from "${sourceName}" (fallback=${usedFallback})`,
  );

  appRow.scrollIntoView({ block: "nearest" });
  try {
    appRow.focus({ preventScroll: true });
  } catch {
    /* noop */
  }
  appRow.click();
  await sleep(180);

  const opts = {
    key: "c",
    code: "KeyC",
    keyCode: 67,
    which: 67,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  } as const;
  appRow.dispatchEvent(new KeyboardEvent("keydown", opts));
  appRow.dispatchEvent(new KeyboardEvent("keyup", opts));
  await sleep(250);

  const copied = await readClipboardText();
  if ("error" in copied) {
    return {
      ok: false,
      yaml: null,
      source: sourceName,
      warnings: [...warnings, `clipboard read failed: ${copied.error}`],
    };
  }
  const text = copied.text;
  if (!text || text.length < 8) {
    return {
      ok: false,
      yaml: null,
      source: sourceName,
      warnings: [...warnings, "clipboard empty after Ctrl+C — the synthetic event may have been ignored"],
    };
  }
  if (!looksLikeFullAppYaml(text)) {
    return {
      ok: false,
      yaml: null,
      source: sourceName,
      warnings: [
        ...warnings,
        `clipboard after Ctrl+C was not App YAML: ${previewClipboard(text)}`,
      ],
    };
  }

  console.info(
    `[pavibe pull] captured ${text.length} chars from "${sourceName}"`,
  );
  return { ok: true, yaml: text, source: sourceName, warnings };
}

export async function selectAppForCopy(): Promise<{
  ok: boolean;
  source: string | null;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const root = findTreeRoot();
  if (!root) warnings.push("tree root selector not found; searching whole document");
  const scope = root ?? document.body;

  let appRow: HTMLElement | null = null;
  const exactApp = findExactTextElement(scope, "App");
  if (exactApp) {
    appRow = closestClickableRow(exactApp);
    console.info(
      `[pavibe pull] select exact App <${exactApp.tagName.toLowerCase()}>; row <${appRow.tagName.toLowerCase()}> text=${JSON.stringify(textOf(appRow))}`,
    );
  }
  if (!appRow) {
    appRow = findControlRow("App");
  }
  if (!appRow) {
    const rows = findRowsInScope(scope);
    return {
      ok: false,
      source: null,
      warnings: [
        ...warnings,
        `could not locate 'App' row; scanned ${rows.length} rows; sample=${sampleRows(rows)}`,
      ],
    };
  }

  appRow.scrollIntoView({ block: "nearest" });
  try {
    appRow.focus({ preventScroll: true });
  } catch {
    /* noop */
  }
  appRow.click();
  await sleep(180);
  return {
    ok: true,
    source: controlNameFromRow(appRow) ?? "App",
    warnings,
  };
}

export async function applyAppYaml(yaml: string): Promise<ApplyResult> {
  const selected = await selectAppForCopy();
  if (!selected.ok) {
    return {
      ok: false,
      reason: selected.warnings[0] ?? "could not select App",
    };
  }
  let clipboardOk = false;
  try {
    await writeClipboard(yaml);
    clipboardOk = true;
  } catch (err) {
    return {
      ok: false,
      reason: `clipboard write failed: ${(err as Error).message}`,
    };
  }
  const appRow = findControlRow("App") ?? document.body;
  await dispatchPaste(appRow, yaml);
  return {
    ok: true,
    reason: clipboardOk
      ? "app YAML pasted to Studio"
      : "app YAML paste dispatched without clipboard confirmation",
  };
}

async function getCapabilities(): Promise<StudioCapabilities> {
  const root = findTreeRoot();
  const scope = root ?? document.body;
  let canTrustedInput = false;
  try {
    const reply = (await chrome.runtime.sendMessage({
      kind: "pavibe:has_debugger_permission",
    })) as { ok: boolean } | undefined;
    canTrustedInput = !!reply?.ok;
  } catch {
    /* sw might be off */
  }
  return {
    canFindTree: !!root,
    canSelectApp: !!findExactTextElement(scope, "App") || !!findControlRow("App"),
    canTrustedInput,
    canReadClipboard: typeof navigator.clipboard?.readText === "function",
  };
}

export async function readAppYamlFromClipboard(source: string): Promise<PullResult> {
  const copied = await readClipboardText();
  if ("error" in copied) {
    return {
      ok: false,
      yaml: null,
      source,
      warnings: [`clipboard read failed: ${copied.error}`],
    };
  }
  if (!copied.text || copied.text.length < 8) {
    return {
      ok: false,
      yaml: null,
      source,
      warnings: ["clipboard empty after copy"],
    };
  }
  if (!looksLikeFullAppYaml(copied.text)) {
    return {
      ok: false,
      yaml: null,
      source,
      warnings: [`clipboard was not App YAML: ${previewClipboard(copied.text)}`],
    };
  }
  return { ok: true, yaml: copied.text, source, warnings: [] };
}

/**
 * List the top-level screen names currently visible in the Studio tree.
 * Excludes well-known non-screen roots ("App", "Components") so callers can
 * compare snapshots before/after a paste to detect what Studio created.
 */
function listScreenNames(): string[] {
  const root = findTreeRoot();
  // Defensive: without a real tree root the document.body fallback picks up
  // unrelated nav rows (Skip / Power / Environment / etc.). Better to
  // return empty than confuse the diff snapshot.
  if (!root) return [];
  const scope: Element = root;
  const items = findRowsInScope(scope);
  let minLevel = Infinity;
  for (const item of items) {
    const lvl = getAriaLevel(item);
    if (lvl > 0 && lvl < minLevel) minLevel = lvl;
  }
  const acceptLevel = (item: HTMLElement): boolean => {
    if (!isFinite(minLevel)) return true;
    return getAriaLevel(item) === minLevel;
  };
  const names = new Set<string>();
  for (const item of items) {
    if (!acceptLevel(item)) continue;
    const name = controlNameFromRow(item);
    if (!name) continue;
    if (name === "App" || name === "Components" || name === "ComponentDefinitions") continue;
    names.add(name);
  }
  return [...names];
}

export const studioAdapter: StudioAdapter = {
  getCapabilities,
  detectStudioState,
  applyServerMessage,
  pullFullApp,
  selectAppForCopy,
  readAppYamlFromClipboard,
  applyAppYaml,
};

async function readClipboardText(): Promise<{ text: string } | { error: string }> {
  try {
    return { text: await navigator.clipboard.readText() };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

function looksLikeFullAppYaml(text: string): boolean {
  return /^\s*Screens\s*:/m.test(text);
}

function previewClipboard(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const clipped = firstLine.length > 80 ? `${firstLine.slice(0, 80)}...` : firstLine;
  return `${JSON.stringify(clipped)} (${text.length} chars)`;
}

function sampleRows(rows: HTMLElement[]): string {
  return rows
    .slice(0, 12)
    .map((row) => {
      const text = (row.textContent ?? "").trim().replace(/\s+/g, " ");
      return text.length > 40 ? `${text.slice(0, 40)}...` : text;
    })
    .filter(Boolean)
    .join(" | ");
}

export function detectStudioState(): {
  isOpen: boolean;
  appName?: string;
} {
  const treeRoot = findTreeRoot();
  if (!treeRoot) return { isOpen: false };
  const titleEl = document.querySelector(
    '[data-test-id="app-name"], h1, [aria-label*="App name" i]',
  );
  const appName = titleEl?.textContent?.trim() || undefined;
  return { isOpen: true, appName };
}
