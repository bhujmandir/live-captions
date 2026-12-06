// The port the engine runs on, against the one the overlay URL names.
//
// The video mixer's browser input stores http://127.0.0.1:8765/?overlay=1 (ADR 0002). An
// engine on any other port is healthy and reachable from this page while the
// hall overlay shows nothing, which is the one combination no other status
// reports. Everything that says so reads its condition and words from here.

import type { StatusItem } from "./status";

/** The port the saved overlay URL names. Frozen by ADR 0002. */
export const OVERLAY_PORT = 8765;
export const PORT_MIN = 1024;
export const PORT_MAX = 65535;

/** The running port when it is known and not the one the overlay URL names, else null. */
export function offOverlayPort(port: number | null | undefined): number | null {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port !== OVERLAY_PORT ? port : null;
}

/**
 * The warning, in full. Beside the Overlay URL card it says "this URL"; where
 * no URL is shown (Preferences) it says where to find one.
 */
export function portWarning(port: number, urlShown = true): string {
  const which = urlShown ? "this URL" : "the overlay URL from Live";
  return `Running on port ${port}. The overlay URL saved in your video mixer still uses ${OVERLAY_PORT} unless you changed it: `
    + `paste ${which} into its browser input, or switch back to ${OVERLAY_PORT}.`;
}

/** The status strip's item, or null when the port is the expected one or unknown. */
export function portStatus(port: number | null | undefined): StatusItem | null {
  const p = offOverlayPort(port);
  if (p === null) return null;
  return {
    label: `Port ${p}`,
    tone: "warn",
    detail: `The engine is on port ${p}, not ${OVERLAY_PORT}. The overlay URL saved in your video mixer still uses ${OVERLAY_PORT} `
      + `unless you changed it, so the hall overlay shows nothing until it is updated. Live has the URL to paste.`,
  };
}

export type PortParse = { ok: true; port: number } | { ok: false; error: string };

/** A typed port, checked. Whole numbers from 1024 to 65535 only. */
export function parsePort(text: string): PortParse {
  const t = (text ?? "").trim();
  if (!/^\d+$/.test(t)) return { ok: false, error: `A whole number from ${PORT_MIN} to ${PORT_MAX}.` };
  const n = Number(t);
  if (n < PORT_MIN || n > PORT_MAX) return { ok: false, error: `A whole number from ${PORT_MIN} to ${PORT_MAX}.` };
  return { ok: true, port: n };
}

// ── The shell's fallback ────────────────────────────────────────────────────
//
// When the preferred port is busy, the desktop shell starts the engine on a
// free one rather than refusing to start. The banner says so; it never blocks.
// The bridge calls are optional and their payload is checked here, so an older
// or newer shell degrades to the plain-browser banner rather than breaking.

export type PortHolder = {
  pid: number;
  name: string;
  process?: string;
  commandLine?: string;
  startedAt?: string;
  ownedByUser?: boolean | null;
};

export type PortStatus = {
  preferred: number;
  actual: number;
  preferredBusy: boolean;
  holder: PortHolder | null;
  legacy: boolean;
  canStop: boolean;
  reason: string | null;
};

const isPort = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= PORT_MAX;
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** The shell's port status, or null when it is not one we can read. */
export function normalizePortStatus(raw: unknown): PortStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!isPort(r.preferred) || !isPort(r.actual)) return null;
  let holder: PortHolder | null = null;
  const h = r.holder as Record<string, unknown> | null | undefined;
  if (h && typeof h === "object" && isPort(h.pid) && str(h.name)) {
    holder = {
      pid: h.pid as number,
      name: str(h.name)!,
      process: str(h.process),
      commandLine: str(h.commandLine),
      startedAt: str(h.startedAt),
      ownedByUser: typeof h.ownedByUser === "boolean" ? h.ownedByUser : null,
    };
  }
  return {
    preferred: r.preferred,
    actual: r.actual,
    preferredBusy: r.preferredBusy === true,
    holder,
    legacy: r.legacy === true,
    canStop: r.canStop === true && holder !== null,
    reason: str(r.reason) ?? null,
  };
}

export type BannerModel = {
  /** The port the overlay URL names: the shell's preferred port, or 8765 in a browser. */
  preferred: number;
  /** Where the engine is. The Copy action builds its URL from this. */
  actual: number;
  message: string;
  /** "Move back": null when the shell cannot; disabled with a reason while the port is held. */
  move: { disabled: boolean; reason: string | null } | null;
  /** "Details": null without a shell status to show. */
  details: boolean;
};

/**
 * Whether to show the banner, and what it offers.
 *
 * With a shell status: shown whenever the engine is not on the preferred port.
 * Without one (a plain browser, or a shell too old to report): shown when the
 * engine is not on 8765, with Copy only, and without claiming to know why.
 */
export function portBanner(
  status: PortStatus | null,
  enginePort: number | null | undefined,
  can: { reclaim: boolean },
): BannerModel | null {
  if (status) {
    if (status.actual === status.preferred) return null;
    const { preferred, actual } = status;
    return {
      preferred,
      actual,
      message: `Port ${preferred} was busy, so Live Captions is running on ${actual}. `
        + `The overlay URL saved in your video mixer uses ${preferred} until you update it.`,
      move: can.reclaim
        ? { disabled: status.preferredBusy, reason: status.preferredBusy ? stillBusy(status) : null }
        : null,
      details: true,
    };
  }
  const p = offOverlayPort(enginePort);
  if (p === null) return null;
  return {
    preferred: OVERLAY_PORT,
    actual: p,
    message: `Live Captions is running on port ${p}, not ${OVERLAY_PORT}. `
      + `The overlay URL saved in your video mixer uses ${OVERLAY_PORT} until you update it.`,
    move: null,
    details: false,
  };
}

function stillBusy(s: PortStatus): string {
  if (s.legacy) return `An older Live Captions is still using ${s.preferred}.`;
  if (s.holder) return `${s.holder.name} is still using ${s.preferred}.`;
  return `${s.preferred} is still in use.`;
}

export type HolderDetails = {
  title: string;
  body: string;
  rows: { label: string; value: string; mono?: boolean }[];
  /** Offer "Stop it and use <preferred>". */
  canStop: boolean;
  /** Why it cannot be stopped from here, when it is held and cannot. */
  stopNote: string | null;
};

/** The Details panel's words, from the shell's status. */
export function holderDetails(s: PortStatus, now: number = Date.now()): HolderDetails {
  const p = s.preferred;
  if (!s.preferredBusy) {
    return {
      title: `${p} is free now`,
      body: `Whatever was using it has stopped. Move back to ${p} and the saved overlay URL works again without changes.`,
      rows: [], canStop: false, stopNote: null,
    };
  }
  const h = s.holder;
  const rows: HolderDetails["rows"] = [];
  if (h) {
    rows.push({ label: "Program", value: programLabel(h) });
    rows.push({ label: "Process ID", value: String(h.pid) });
    if (h.commandLine) rows.push({ label: "Command line", value: h.commandLine, mono: true });
    const since = h.startedAt ? formatSince(h.startedAt, now) : null;
    if (since) rows.push({ label: "Running", value: since });
  }
  const canStop = s.canStop && h !== null;
  const stopNote = canStop ? null
    : h && h.ownedByUser === false ? "It belongs to another user on this computer, so this app cannot stop it."
    : h ? "This app cannot stop it. Close it yourself, or restart the computer."
    : null;
  if (s.legacy) {
    return {
      title: `An older Live Captions is using ${p}`,
      body: "Most likely the setup this app replaces, still started by a scheduled task or a terminal window. "
        + "If this app is the one the hall uses now, the older one can be stopped.",
      rows, canStop, stopNote,
    };
  }
  if (h) {
    return { title: `${h.name} is using ${p}`, body: `While it runs, Live Captions stays on ${s.actual}.`, rows, canStop, stopNote };
  }
  return {
    title: `Something else is using ${p}`,
    body: s.reason ? asSentenceText(s.reason) : "This app could not tell which program it is.",
    rows, canStop: false, stopNote: null,
  };
}

/** The holder's name, with its process name in brackets only when that adds something. */
export function programLabel(h: Pick<PortHolder, "name" | "process">): string {
  const p = (h.process || "").trim();
  return p && !h.name.toLowerCase().includes(p.toLowerCase()) ? `${h.name} (${p})` : h.name;
}

/** Whether the app banner is up: the Overlay URL card and Preferences then say less. */
export function bannerShowing(status: PortStatus | null, enginePort: number | null | undefined): boolean {
  return portBanner(status, enginePort, { reclaim: false }) !== null;
}

/** The one quiet line said instead of the full warning while the banner is up. */
export function portQuietLine(port: number): string {
  return `On port ${port}, see the banner above.`;
}

function asSentenceText(t: string): string {
  const s = t.trim();
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

/** "Since 07:42, 3 h ago", or "Since 4 Dec 07:42, 2 days ago". Null for a time it cannot read. */
export function formatSince(iso: string, now: number): string | null {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  const n = new Date(now);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  const when = sameDay ? clock : `${d.getDate()} ${MONTHS[d.getMonth()]} ${clock}`;
  const mins = Math.max(0, Math.round((now - t) / 60000));
  const ago = mins < 1 ? "just now"
    : mins < 60 ? `${mins} min ago`
    : mins < 48 * 60 ? `${Math.round(mins / 60)} h ago`
    : `${Math.round(mins / 1440)} days ago`;
  return `Since ${when}, ${ago}`;
}
