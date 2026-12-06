// Wire-level types — keep in sync with live_captions.py's WS message shapes.

export type Direction = { source: string; target: string };

// State of the server's link to the speech service — NOT this browser's own
// socket to the server (that's `conn` in the store). `idle` means nothing is
// capturing, which must never be painted as a fault.
export type LinkState = "connected" | "disconnected" | "idle";

// Why the link went down. `dropped` and `error` are faults; `closed` is the
// service hanging up on an idle connection, or a direction flip closing it on
// purpose, and reads very differently to the operator.
export type LinkReason = "dropped" | "error" | "closed" | null;

// This browser's own socket to the captions server — the other half of the
// pair above. Declared here rather than in `store.ts` because `link-health.ts`
// judges it too, and two copies of a three-word union is two things to drift.
export type Connection = "connecting" | "open" | "closed";

export type Feed = {
  id: string;
  label: string;
  stream_key_tail: string;
  target_lang: string;
  enabled: boolean;
  advance_sec: number;
  configured: boolean;
  sent: number;
  errors: number;
  seq?: number;
  queue_size?: number;
  last_sent_at?: number;
  last_error?: string;
};

export type Rule = {
  id: string;
  pattern: string;
  replacement: string;
  regex: boolean;
  enabled: boolean;
  is_exclusion: boolean;
  error: string;
};

export type AudioDevice = {
  id: number;
  name: string;          // for display: the device's name and its host API
  deviceName?: string;   // the name alone, as the driver reports it
  channels: number;
  default: boolean;      // the system default input
  hostApi?: string;
  // False when the driver refuses the tool's capture rate. Windows lists one
  // physical input once per host API under the same name, and not all of them
  // work — see list_audio_devices() in live_captions.py.
  worksAt16k?: boolean;
};

export type TranscriptEntry = {
  ts: string;             // local ISO when received in browser
  text: string;
  raw: string;
  rulesFired: string[];
};

// Past-session metadata as exposed by GET /api/sessions. Mirrors the
// SessionRecorder header + footer; jsonl_url / srt_url are static
// /results/ paths the React UI can link directly.
export type SessionMeta = {
  id:           string;       // filename without extension
  started_at:   string;
  ended_at:     string;
  source_lang:  string;
  target_lang:  string;
  audio_source: string;
  device:       string | null;
  file:         string | null;
  final_count:  number;
  elapsed_s:    number;
  jsonl_url:    string;
  srt_url:      string | null;
  active:       boolean;
  size_bytes:   number;
};

// Single past-session detail: header + the final captions as parsed
// from the JSONL on the server. Same shape the live transcript uses.
export type SessionDetail = {
  session: SessionMeta;
  finals: Array<{
    ts:          string;
    elapsed_s:   number;
    raw:         string;
    text:        string;
    rules_fired: string[];
    audio_level: number | null;
  }>;
};

// Server-rendered boot config (GET /api/config). Fetched once before the
// React tree mounts so we can set document.title, write the --accent CSS
// var, and populate the lang dropdowns from a single source of truth.
export type AppConfig = {
  appName:       string;
  accentHsl:     string;          // HSL channels, e.g. "28 100% 55%"
  defaultSource: string;
  defaultTarget: string;
  sarvamLangs:   Array<[string, string]>;
  mayuraLangs:   string[];
  // Sarvam STT models the settings dropdown may offer — the single source
  // of truth lives server-side (SARVAM_MODELS in live_captions.py) so the
  // UI and the server can't drift apart on which model ids are valid.
  sarvamModels:  Array<{ id: string; label: string }>;
};

// One log record in the debug ring buffer.
export type LogRow = {
  t:      number;
  level:  string;
  logger: string;
  msg:    string;
};

// Union of every type:... WS frame the backend can emit.
export type WsMsg =
  | { type: "session_status"; running: boolean; lang_source: string; lang_target: string;
       audio_source?: string; device?: string; file?: string; }
  | { type: "final";   text: string; raw: string; rules_fired: string[]; target_lang: string }
  | { type: "partial"; text: string }
  | { type: "level";   peak: number }
  | { type: "stopped" }
  | { type: "clear" }
  | { type: "reconnected"; attempt: number }
  | { type: "connection"; state: LinkState; attempt: number; reason: LinkReason;
       retry_in_sec: number | null }
  | { type: "feeds_list"; feeds: Feed[] }
  | { type: "rules_list"; rules: Rule[] }
  | { type: "session_saved"; jsonl?: string; srt?: string; jsonl_url?: string | null; srt_url?: string | null }
  | { type: "log_snapshot"; logs: LogRow[] }
  | { type: "log";          record: LogRow }
  // A profile the desk applied with Apply now: the SAVED settings, for the overlays
  // showing it (and, for the hall default, those whose URL named no profile).
  | { type: "profile_apply"; name: string; source: "builtin" | "saved" | "modified" | null;
       settings: Record<string, unknown> | null; default?: boolean }
  ;

// One caption profile as GET /api/profiles returns it. `source` says where
// the settings came from: shipped with the server (`builtin`), saved by an
// operator (`saved`), or a saved copy shadowing a built-in of the same name
// (`modified` — deleting it reverts to the built-in rather than removing it).
export type ProfileEntry = {
  name:     string;
  source:   "builtin" | "saved" | "modified";
  settings: Record<string, unknown>;
  saved_at: string | null;
};

export type ProfileDeleteResult = {
  deleted: string;
  reverted_to_builtin: boolean;
  // The deleted profile was the hall default, and is not any more.
  cleared_default?: boolean;
};

export type ProfileList = { profiles: ProfileEntry[]; default?: string | null };

export type ProfileApplyResult = { name: string; default: boolean; surfaces: number };

// One picture in the background library (`/api/backgrounds`).
export type BackgroundEntry = { name: string; url: string; size: number | null };

// The slice of GET /api/overlay-status the operator UI reads. The endpoint
// returns much more; only what is typed here is relied on, and all of it is
// optional because a status endpoint that answers at all is already a win.
export type OverlayStatusSurface = {
  surface:  string;
  stale?:   boolean;
  profile?: { name: string; found: boolean } | null;
};
export type OverlayStatus = {
  surfaces?:         OverlayStatusSurface[];
  profile_warnings?: string[];
};
