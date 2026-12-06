// The port fallback, as words and decisions. No Electron imports: tested
// under `node --test` (test/portstatus.test.ts).
//
// A port conflict never blocks the app. If the preferred port (8765 unless
// changed) is held by something that is not one of our engines, the engine
// starts on the first free port above it and the app opens as usual; this
// module builds what the operator is told about that (the PortStatus the
// banner reads, the notification, the tray line) and decides when the shell
// may move back by itself.

import type { PortHolderInfo, PortStatus } from "../shared/types";
import type { Holder } from "./portholder";

/** Wait this long after an automatic move back before trying another. */
export const AUTO_MOVE_COOLDOWN_MS = 30_000;

export function holderInfo(h: Holder | null): PortHolderInfo | null {
  if (!h) return null;
  const info: PortHolderInfo = { pid: h.pid, name: h.name };
  if (h.process) info.process = h.process;
  if (h.commandLine) info.commandLine = h.commandLine;
  if (h.startedAt) info.startedAt = h.startedAt;
  if (typeof h.ownedByUser === "boolean") info.ownedByUser = h.ownedByUser;
  return info;
}

export interface PortFacts {
  preferred: number;
  actual: number;
  preferredBusy: boolean;
  holder: Holder | null;
  legacy: boolean;
  /** Why the holder could not be identified, when it could not. */
  unknownReason?: string;
  /** PIDs that are this app (the shell, its engine): never offered for stopping. */
  selfPids: number[];
}

export function buildPortStatus(f: PortFacts): PortStatus {
  const busy = f.preferredBusy;
  const holder = busy ? holderInfo(f.holder) : null;
  const s: PortStatus = { preferred: f.preferred, actual: f.actual, preferredBusy: busy, holder };
  if (busy && f.legacy) s.legacy = true;
  if (holder && holder.ownedByUser === true && !f.selfPids.includes(holder.pid)) s.canStop = true;
  if (busy && !holder) s.reason = f.unknownReason ?? "This app could not tell which program it is.";
  return s;
}

export function samePortStatus(a: PortStatus | null, b: PortStatus | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Who holds the preferred port, in a few words: "Python (http.server)". */
export function holderPhrase(s: Pick<PortStatus, "holder" | "legacy">): string {
  if (s.legacy) return "an older Live Captions";
  return s.holder ? s.holder.name : "another program";
}

/** The one notification when the engine starts somewhere other than the preferred port. */
export function fallbackNotice(preferred: number, actual: number): { title: string; body: string } {
  return {
    title: `Live Captions is on port ${actual}`,
    body: `Port ${preferred} was busy, so Live Captions is running on ${actual}. Update the overlay URL in your video mixer or move back to ${preferred}.`,
  };
}

export function movedBackNotice(preferred: number, from: number): { title: string; body: string } {
  return {
    title: `Live Captions is back on port ${preferred}`,
    body: `Port ${preferred} became free, so Live Captions moved back from ${from}. The saved overlay URL works again as it was.`,
  };
}

/** The tray's status line while off the preferred port. */
export function trayPortLine(preferred: number, actual: number): string {
  return `Running on port ${actual} (not ${preferred})`;
}

/** Why "move back" cannot happen now, or null if it can. */
export function reclaimRefusal(s: PortStatus): string | null {
  if (s.actual === s.preferred) return null;
  if (!s.preferredBusy) return null;
  if (s.legacy) return `An older Live Captions is still using port ${s.preferred}.`;
  if (s.holder) return `${s.holder.name} (PID ${s.holder.pid}) is still using port ${s.preferred}.`;
  return `Port ${s.preferred} is still in use.`;
}

/**
 * Whether to move back to the preferred port without asking: only when it is
 * free, captions are known to be off (never while capturing, never when it
 * cannot be told), and the last automatic move was not just now (a port that
 * flaps must not bounce the engine).
 */
export function shouldAutoMoveBack(a: {
  actual: number;
  preferred: number;
  preferredFree: boolean;
  capturing: boolean | null;
  lastAutoMoveAt: number;
  now: number;
}): boolean {
  if (a.actual === a.preferred || !a.preferredFree) return false;
  if (a.capturing !== false) return false;
  return a.now - a.lastAutoMoveAt >= AUTO_MOVE_COOLDOWN_MS;
}
