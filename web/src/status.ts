// The four things the status strip reports, each on its own terms.
//
// They are four because they fail separately (CONTEXT.md): the server link is
// this page's socket; the speech link is the server's connection to the speech
// service, meaningful only while capturing; capturing is whether audio is being
// read; surfaces are the browsers that report what they show. A single
// "connected" light would answer none of them.

import type { Connection, LinkState, LinkReason } from "./types";
import { deskNotice, type SocketState } from "./link-health";

export type Tone = "ok" | "warn" | "fault" | "idle";

export type StatusItem = { label: string; tone: Tone; detail: string };

export function serverLinkStatus(socket: SocketState): StatusItem {
  const notice = deskNotice(socket, { state: "idle", reason: null, running: false });
  if (socket.conn === "open") {
    return { label: "Server", tone: "ok", detail: "This page is connected to the captions server." };
  }
  if (notice === "down") {
    return {
      label: "Server unreachable",
      tone: "fault",
      detail: "This page cannot reach the captions server, so it cannot know whether anything is capturing. The overlay will show CAPTIONS OFFLINE after ten seconds.",
    };
  }
  return { label: "Connecting", tone: "idle", detail: "Opening this page's connection to the captions server." };
}

export function speechLinkStatus(
  conn: Connection,
  link: { state: LinkState; reason: LinkReason; attempt: number },
  running: boolean,
  socket: SocketState,
): StatusItem {
  if (conn !== "open") {
    return { label: "Speech unknown", tone: "idle", detail: "Unknown until this page can reach the captions server." };
  }
  if (!running) {
    return { label: "Speech idle", tone: "idle", detail: "Nothing is capturing, so the speech service is not connected. That is not a fault." };
  }
  const notice = deskNotice(socket, { state: link.state, reason: link.reason, running });
  if (notice === "down") {
    return {
      label: "Speech down",
      tone: "fault",
      detail: `The server lost the speech service. The overlay has been cleared so the hall is not left reading an old line. Retrying, attempt ${link.attempt + 1}.`,
    };
  }
  if (notice === "reconnecting") {
    return { label: "Speech reopening", tone: "warn", detail: "The connection closed and is being reopened. Normal after a language flip or a long pause." };
  }
  if (link.state === "connected") {
    return { label: "Speech", tone: "ok", detail: "The server is connected to the speech service." };
  }
  return { label: "Speech connecting", tone: "warn", detail: "The server is opening its connection to the speech service." };
}

export function capturingStatus(conn: Connection, running: boolean, elapsed: string | null): StatusItem {
  if (conn !== "open") {
    return { label: "Capture unknown", tone: "idle", detail: "Unknown until this page can reach the captions server." };
  }
  if (running) {
    return {
      label: elapsed ? `Capturing ${elapsed}` : "Capturing",
      tone: "ok",
      detail: "A session is open and audio is being read from the input. Whether captions are on air can only be seen on the output itself.",
    };
  }
  return { label: "Not capturing", tone: "idle", detail: "The server is up and doing nothing. Press Start captions to begin." };
}

/** "1:02:03" or "4:05", for how long a capture has run. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}
