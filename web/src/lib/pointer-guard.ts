// A last line of defence for "nothing on the page can be clicked".
//
// Radix's modal layers (dialogs, menus) set `pointer-events: none` on <body>
// while they are open and put the old value back when they close. Two copies
// of its layer code in one bundle each keep their own idea of "the old value",
// and a dialog opened from a menu then restores `none`: the page looks normal
// and ignores every click. That shipped once (the profile switcher). The real
// fix is one copy (src/deps.test.ts holds that); this guard means a future
// regression costs a console warning, not an operator locked out mid-katha.

/** Anything open that legitimately blocks the page behind it. */
const OPEN_LAYER = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  "[data-radix-popper-content-wrapper]",
].join(",");

/** Long enough for a closing animation to finish and Radix to restore itself. */
export const SETTLE_MS = 400;

/** Is <body> blocked with nothing open that should block it? */
export function bodyStuck(doc: Document): boolean {
  return doc.body.style.pointerEvents === "none" && doc.querySelector(OPEN_LAYER) === null;
}

/**
 * Watch <body>'s style; when it is blocked and stays blocked with no open
 * layer for SETTLE_MS, clear it. Returns the stop function.
 */
export function startPointerGuard(doc: Document = document): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const check = () => {
    if (timer !== null || !bodyStuck(doc)) return;
    timer = setTimeout(() => {
      timer = null;
      if (!bodyStuck(doc)) return;
      doc.body.style.pointerEvents = "";
      console.warn("[pointer-guard] <body> was left unclickable with no dialog or menu open; cleared it.");
    }, SETTLE_MS);
  };
  const observer = new MutationObserver(check);
  // Layers closing (nodes removed) is when a stale `none` becomes visible.
  observer.observe(doc.body, { attributes: true, attributeFilter: ["style"], childList: true });
  check();
  return () => {
    observer.disconnect();
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}
