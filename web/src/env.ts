// Browser globals, read defensively so this module tree can be imported
// under plain node.
//
// Why this file exists: the overlay is the surface the hall reads and it had
// no tests, because `store.ts` and `settings.ts` both touched `location` and
// `localStorage` at MODULE level. Importing either one outside a browser threw
// before a single test could run, so the code that failed in front of a full
// congregation was the only code in the repo that could not be tested.
//
// These are deliberately not a jsdom shim. A shim would let a test pass while
// depending on a browser detail that vMix's Chromium 51 does not have. This
// gives back exactly what the callers need — query params, an origin, a
// key/value store — and honest empty answers when there is no browser.

/** Query string of the current document, or "" when there is no browser. */
export function search(): string {
  return typeof location === "undefined" ? "" : location.search;
}

/** Parsed query params. Empty (not undefined) off-browser, so callers need no guard. */
export function params(): URLSearchParams {
  return new URLSearchParams(search());
}

/** Origin of the current document, or "" when there is no browser. */
export function origin(): string {
  return typeof location === "undefined" ? "" : location.origin;
}

// localStorage throws rather than returning null in a few real situations —
// Safari private browsing, and a file:// origin — so every access is guarded.
// A settings read that throws would take the overlay down with it, and the
// overlay going down is a blank caption bar in a full hall.

// ── One store across ports ──────────────────────────────────────────────────
//
// localStorage belongs to an origin. When the desktop shell falls back from
// 8765 to a free port, the operator page loads from 127.0.0.1:8766 and would
// start with none of the operator's choices: not the input device, not the
// language pair, not the session tuning. A capture on the wrong microphone is
// the result. A shell that offers `uiState` (a snapshot, read when the window
// opened) and `setUiState` keeps these across ports; the page mirrors every
// write to it and prefers it on read. Without it, and always in vMix's
// browser, which has no `window.desktop`, this is localStorage exactly as before.

type ShellStore = {
  uiState?: Record<string, unknown> | null;
  setUiState?: (key: string, value: string) => void;
};

/** Writes made in this page, read before the shell's snapshot, which is taken once. */
const written: Record<string, string> = {};

function shellStore(): ShellStore | null {
  try {
    if (typeof window === "undefined") return null;
    const d = (window as unknown as { desktop?: ShellStore & { isDesktop?: unknown } }).desktop;
    return d && d.isDesktop === true ? d : null;
  } catch {
    return null;
  }
}

function fromShell(key: string): string | null {
  const d = shellStore();
  if (!d || typeof d.setUiState !== "function") return null;
  if (Object.prototype.hasOwnProperty.call(written, key)) return written[key];
  const v = d && d.uiState && typeof d.uiState === "object" ? d.uiState[key] : undefined;
  return typeof v === "string" ? v : null;
}

function toShell(key: string, value: string): void {
  const d = shellStore();
  if (!d || typeof d.setUiState !== "function") return;
  written[key] = value;
  try { d.setUiState(key, value); } catch { /* the shell refused: localStorage still has it */ }
}

function fromLocal(key: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * Stored value for `key`, or null when unavailable for any reason. The
 * shell's copy wins when there is one; a value only this origin has is handed
 * to the shell on first read, which carries an existing install's choices
 * over the first time a fallback port is used.
 */
export function readStored(key: string): string | null {
  const shell = fromShell(key);
  if (shell !== null) return shell;
  const local = fromLocal(key);
  if (local !== null) toShell(key, local);
  return local;
}

/** Store `value` under `key`, here and in the shell. Silently does nothing when unavailable. */
export function writeStored(key: string, value: string): void {
  toShell(key, value);
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(key, value);
  } catch {
    /* ignore — persistence is a convenience, never a requirement */
  }
}

/** Test seam: forget this page's writes. */
export function _resetStoredForTests(): void {
  for (const k of Object.keys(written)) delete written[k];
}
