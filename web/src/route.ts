// Which screen the operator page opens on, from its URL.
//
// The desktop shell's tray item "Preferences…" loads `/?view=settings`
// (optionally `&section=startup`). There is no router: this is read once at
// load and turned into the store's tab. Never consulted on the overlay —
// `?overlay=1` and its parameters belong to ADR 0002 and are untouched.

export type Tab = "live" | "appearance" | "transcript" | "outputs" | "rules" | "preferences";

const VIEWS: Record<string, Tab> = {
  live: "live",
  appearance: "appearance",
  transcript: "transcript",
  outputs: "outputs",
  rules: "rules",
  "word-rules": "rules",
  settings: "preferences",
  preferences: "preferences",
};

/** `?view=settings&section=startup` → { tab: "preferences", section: "startup" }. */
export function viewFromSearch(search: string): { tab: Tab | null; section: string | null } {
  let params: URLSearchParams;
  try { params = new URLSearchParams(search); } catch { return { tab: null, section: null }; }
  const view = (params.get("view") || "").trim().toLowerCase();
  const tab = VIEWS[view] ?? null;
  const raw = (params.get("section") || "").trim().toLowerCase();
  const section = tab === "preferences" && /^[a-z0-9_-]{1,40}$/.test(raw) ? raw : null;
  return { tab, section };
}
