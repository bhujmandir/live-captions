// The operator UI's own choices (input device, language pair, layout, theme),
// kept by the shell rather than by the page's localStorage.
//
// localStorage belongs to an origin, and the origin is the port: after a
// fallback from 8765 to 8766 the page would start with none of the operator's
// choices, and Start would capture from the system default microphone instead
// of the desk input. The page reads `window.desktop.uiState` (a snapshot taken
// by the preload when the page loads) and mirrors every write here through
// `setUiState`, so the choices survive any port.
//
// One JSON file in userData, written whole and atomically (temp file, then
// rename), capped in size. Values are opaque strings; they are never logged.
// No Electron imports: tested under `node --test` (test/uistate.test.ts).

import fs from "node:fs";
import path from "node:path";

export const UI_STATE_FILE = "ui-state.json";
export const UI_STATE_MAX_BYTES = 256 * 1024;
const MAX_KEY_LENGTH = 200;

export type UiState = Record<string, string>;

export interface SetResult {
  ok: boolean;
  /** Why it was refused; nothing was written. */
  reason?: string;
}

export class UiStateStore {
  private state: UiState | null = null;

  constructor(
    readonly file: string,
    private readonly maxBytes = UI_STATE_MAX_BYTES,
    private readonly warn: (msg: string) => void = () => undefined,
  ) {}

  /** The current state, read from disk once. A missing or unreadable file is an empty state. */
  snapshot(): UiState {
    if (!this.state) this.state = this.load();
    return { ...this.state };
  }

  /** Set (or with null, delete) one key, and write the file. */
  set(key: unknown, value: unknown): SetResult {
    if (typeof key !== "string" || !key || key.length > MAX_KEY_LENGTH) {
      return { ok: false, reason: "the key must be a string of 1 to 200 characters" };
    }
    if (value !== null && typeof value !== "string") {
      return { ok: false, reason: `the value for ${key} must be a string or null` };
    }
    const cur = this.snapshot();
    const next: UiState = { ...cur };
    if (value === null) {
      if (!(key in next)) return { ok: true };
      delete next[key];
    } else {
      if (next[key] === value) return { ok: true };
      next[key] = value;
    }
    const text = JSON.stringify(next);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > this.maxBytes) {
      return { ok: false, reason: `${key} would make the UI state ${bytes} bytes, over the ${this.maxBytes} byte limit` };
    }
    try {
      writeAtomic(this.file, text);
    } catch (err) {
      return { ok: false, reason: `could not write ${this.file}: ${String(err)}` };
    }
    this.state = next;
    return { ok: true };
  }

  private load(): UiState {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.warn(`ui state: cannot read ${this.file}: ${err}`);
      return {};
    }
    try {
      const raw = JSON.parse(text) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
      const out: UiState = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "string") out[k] = v;
      return out;
    } catch (err) {
      // A damaged file must not keep the UI from loading; it is set aside, not deleted.
      this.warn(`ui state: ${this.file} is not valid (${String(err)}); starting empty, the old file is kept as .bad`);
      try {
        fs.renameSync(this.file, this.file + ".bad");
      } catch {
        /* leave it */
      }
      return {};
    }
  }
}

/** Write a file so that a reader sees the old content or the new, never half of either. */
export function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw err;
  }
}
