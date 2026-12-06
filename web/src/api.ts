import type {
  Feed, Rule, AudioDevice, WsMsg, SessionMeta, SessionDetail, AppConfig,
  ProfileEntry, ProfileDeleteResult, OverlayStatus, ProfileList, ProfileApplyResult,
  BackgroundEntry,
} from "./types";
import { useStore } from "./store";
import {
  isOverlay, overlayProfile, overlayUrlNamesNoProfile, overlayTakesAppliedProfile,
  settingsForAppliedProfile, markOverlayProfile,
} from "./settings";
import { params } from "./env";

// Single WebSocket, reconnects automatically on close.

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

export function connectWs() {
  // One socket per page, however often this is called: a second one would
  // deliver every caption twice and keep its own reconnect loop alive.
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  const { setConn } = useStore.getState();
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const sock = new WebSocket(`${proto}//${location.host}/ws`);
  ws = sock;
  setConn("connecting");
  // Each handler checks it still belongs to the current socket, so a socket
  // that has been replaced can neither schedule a reconnect nor deliver.
  sock.onopen = () => { if (ws === sock) useStore.getState().setConn("open"); };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    useStore.getState().setConn("closed");
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, 1500);
  };
  sock.onerror = () => { /* onclose will fire */ };
  sock.onmessage = (evt) => {
    if (ws !== sock) return;
    let msg: WsMsg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    handleWsMessage(msg);
  };
}

// The whole of the wire protocol, in one place: a pure function from a
// message to a store mutation. Every timing behaviour the hall can see —
// a caption replacing the last, the silence clear, blanking on disconnect —
// arrives through here, so exporting it is what makes those behaviours
// assertable under plain node.
//
// `store` is a parameter so a test can pass an isolated store rather than
// mutating the app-wide singleton.
// `now` is a parameter for the same reason `store` is: arrival time is a fact
// about the message, and a test that cannot control it cannot assert anything
// the silence clear does.
export function handleWsMessage(
  msg: WsMsg,
  store: { getState: () => any } = useStore,
  now: number = Date.now(),
) {
  const st = store.getState();
  switch (msg.type) {
    case "session_status":
      st.setRunning(msg.running);
      st.setLangs(msg.lang_source, msg.lang_target);
      if (msg.device) st.setAudioDevice(msg.device);
      break;
    case "final":
      st.pushFinal(msg.text, msg.raw || "", msg.rules_fired || [], now);
      break;
    case "partial":
      st.setPartialActive(!!(msg.text && msg.text.trim()));
      break;
    case "level":
      st.setAudioPeak(msg.peak);
      break;
    case "stopped":
      st.setRunning(false);
      st.setAudioPeak(null);
      break;
    case "clear":
      st.clearCaption();
      st.setPartialActive(false);
      break;
    case "reconnected":
      // Superseded for this UI by `connection`, which carries the same
      // attempt number plus the state itself. Still emitted on the bus, so
      // anything else reading it keeps working.
      break;
    case "connection":
      st.setLink({
        state:      msg.state,
        attempt:    msg.attempt ?? 0,
        reason:     msg.reason ?? null,
        retryInSec: msg.retry_in_sec ?? null,
      });
      break;
    case "feeds_list":
      st.setFeeds(msg.feeds || []);
      break;
    case "rules_list":
      st.setRules(msg.rules || []);
      break;
    case "session_saved":
      // Stash the static-mount URLs so the Live tab can surface a
      // Download SRT button once a file-mode session finishes. Falls
      // back to deriving `/results/<name>` from the raw path for older
      // servers that don't yet send the *_url fields.
      {
        const srtUrl   = msg.srt_url   ?? (msg.srt   ? `/results/${msg.srt.split("/").pop()}`   : null);
        const jsonlUrl = msg.jsonl_url ?? (msg.jsonl ? `/results/${msg.jsonl.split("/").pop()}` : null);
        st.setLastSession(srtUrl, jsonlUrl);
      }
      break;
    case "log_snapshot":
      st.setLogSnapshot(msg.logs || []);
      break;
    case "log":
      st.pushLog(msg.record);
      break;
    case "profile_apply":
      // The desk pressed "Apply now". Only an overlay acts on it, and only
      // one showing that profile: the operator's own pages keep what they are
      // editing. The settings replace the overlay's in memory; nothing is
      // stored, as nothing on an overlay ever is.
      if (applyOnThisSurface(msg)) {
        st.replaceSettings(settingsForAppliedProfile(
          msg.name, msg.source ?? null, msg.settings ?? null, params(),
        ));
        markOverlayProfile(msg.name);
      }
      break;
  }
}

// Overridable so a test can play an overlay without a browser URL.
export let applyOnThisSurface = (msg: { name: string; default?: boolean }): boolean =>
  isOverlay && overlayTakesAppliedProfile(msg, overlayProfile, overlayUrlNamesNoProfile);

export function setApplyOnThisSurfaceForTest(fn: typeof applyOnThisSurface): void {
  applyOnThisSurface = fn;
}

// ── REST helpers ────────────────────────────────────────────────────

// A GET that has not answered in this long is abandoned, so a stalled server
// costs the polls below one request each, not one more every few seconds.
// Generous because listing audio devices can take seconds on Windows.
// AbortController is missing in Chromium 51: there, no timeout (the overlay
// makes no polling GETs).
export const GET_TIMEOUT_MS = 20_000;

async function jget<T>(url: string): Promise<T> {
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), GET_TIMEOUT_MS) : null;
  try {
    const r = await fetch(url, ac ? { signal: ac.signal } : undefined);
    if (!r.ok) throw new Error(await r.text());
    return await r.json();
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Wrap a polling request so a tick is skipped while the last one is still
 * out. Without it, a server that answers slower than the interval collects
 * a growing queue of identical requests.
 */
export function singleFlight<T>(run: () => Promise<T>): () => Promise<T | undefined> {
  let pending: Promise<T> | null = null;
  return () => {
    if (pending) return Promise.resolve(undefined);
    const p = run();
    pending = p;
    const clear = () => { if (pending === p) pending = null; };
    p.then(clear, clear);
    return p;
  };
}
async function jpost<T>(url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method: "POST",
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}
async function jdelete<T>(url: string): Promise<T> {
  const r = await fetch(url, { method: "DELETE" });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}
async function jput<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

/**
 * The human-readable part of a failed request.
 *
 * The helpers above throw the response body verbatim, and the server answers
 * a refusal with `{"error": "..."}` — so the operator would otherwise read raw
 * JSON. Falls back to whatever text there was.
 */
export function apiErrorMessage(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  try {
    const body = JSON.parse(text);
    if (body && typeof body.error === "string" && body.error) return body.error;
  } catch { /* not JSON — the text is the message */ }
  return text || "Request failed";
}

// ── Devices + capture ──────────────────────────────────────────────
export const api = {
  // Boot config — fetched once before React mounts (see main.tsx). Held
  // in the store so any component can read appName / sarvamLangs etc.
  getConfig:     () => jget<AppConfig>("/api/config"),

  listDevices:   () => jget<{ devices: AudioDevice[] }>("/api/devices"),
  startCapture:  (body: any) => jpost("/api/start", body),
  stopCapture:   () => jpost("/api/stop"),
  setDirection:  (source: string, target: string) =>
                    jpost("/api/direction", { source, target }),

  // Outputs (YouTube CC feeds)
  listFeeds:     () => jget<{ feeds: Feed[] }>("/api/feeds"),
  saveFeed:      (body: Partial<Feed> & { stream_key?: string }) => jpost("/api/feeds", body),
  enableFeed:    (id: string) => jpost(`/api/feeds/${encodeURIComponent(id)}/enable`),
  disableFeed:   (id: string) => jpost(`/api/feeds/${encodeURIComponent(id)}/disable`),
  deleteFeed:    (id: string) => jdelete(`/api/feeds/${encodeURIComponent(id)}`),
  enableAllFeeds:  () => jpost("/api/feeds/enable-all"),
  disableAllFeeds: () => jpost("/api/feeds/disable-all"),

  // Rules
  listRules:     () => jget<{ rules: Rule[] }>("/api/rules"),
  saveRule:      (body: Partial<Rule>) => jpost("/api/rules", body),
  deleteRule:    (id: string) => jdelete(`/api/rules/${encodeURIComponent(id)}`),

  // Test render — server broadcasts a synthetic FINAL so every connected
  // tab (operator + overlay) renders the same text.
  testRender:    (text?: string) => jpost("/api/test-render", text ? { text } : {}),

  // Audio upload — multipart POST. Returns the absolute server-side path
  // that should then be passed as `file` to /api/start with source=file.
  uploadAudio: async (file: File): Promise<{ ok: boolean; path: string; name: string; size: number }> => {
    const fd = new FormData();
    fd.append("file", file, file.name);
    const r = await fetch("/api/upload-audio", { method: "POST", body: fd });
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  },

  // Past sessions browser
  listSessions:   () => jget<{ sessions: SessionMeta[] }>("/api/sessions"),
  getSession:     (id: string) => jget<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`),
  deleteSession:  (id: string) => jdelete(`/api/sessions/${encodeURIComponent(id)}`),

  // Caption profiles — named display settings an overlay loads with
  // `?overlay=1&profile=<name>`. Saved on the server, applied by the page on
  // its next load (no live push).
  listProfiles:  () => jget<ProfileList>("/api/profiles"),
  getProfile:    (name: string) => jget<ProfileEntry>(`/api/profiles/${encodeURIComponent(name)}`),
  saveProfile:   (name: string, settings: Record<string, unknown>) =>
                    jput<ProfileEntry>(`/api/profiles/${encodeURIComponent(name)}`, { settings }),
  deleteProfile: (name: string) =>
                    jdelete<ProfileDeleteResult>(`/api/profiles/${encodeURIComponent(name)}`),
  // Put the SAVED profile on the overlays showing it, now.
  applyProfile:  (name: string) =>
                    jpost<ProfileApplyResult>(`/api/profiles/${encodeURIComponent(name)}/apply`),
  // The profile an overlay URL without `profile=` gets; null for none.
  setDefaultProfile: (name: string | null) =>
                    jput<{ name: string | null }>("/api/profile-default", { name }),

  // Background picture library.
  listBackgrounds:  () => jget<{ backgrounds: BackgroundEntry[] }>("/api/backgrounds"),
  uploadBackground: async (file: File): Promise<BackgroundEntry> => {
    const fd = new FormData();
    fd.append("file", file, file.name);
    const r = await fetch("/api/backgrounds", { method: "POST", body: fd });
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  },
  deleteBackground: (name: string) =>
                    jdelete<{ deleted: string }>(`/api/backgrounds/${encodeURIComponent(name)}`),

  // What every caption surface reports it is showing, plus profile warnings.
  overlayStatus: () => jget<OverlayStatus>("/api/overlay-status"),
};
