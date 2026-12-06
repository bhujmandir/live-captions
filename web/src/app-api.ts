// The application endpoints from docs/desktop-architecture.md: app identity,
// generated settings, key tests, import, onboarding. Operator-only — the
// overlay never imports this module, so nothing here can reach the hall.

export type AppInfo = {
  name?: string;
  pid?: number;
  version: string;
  commit: string;
  mode: "desktop" | "cli";
  data_dir: string;
  log_path: string | null;
  config_path: string;
  first_run: boolean;
  capturing: boolean;
  restart_pending: boolean;
  keyring_backend: string;
  port: number | null;
  // Not in the contract's first draft; read defensively.
  glossary?: GlossaryInfo | null;
};

export type GlossaryInfo = {
  path?: string;
  loaded?: boolean;
  terms?: number;
  has_brief?: boolean;
  error?: string | null;
};

export type SettingType = "secret" | "string" | "bool" | "int" | "float" | "enum" | "path" | "color";
export type SettingValue = string | number | boolean | null;

export type VisibleWhen =
  | { key: string; equals: SettingValue | SettingValue[] }
  | { key: string; not_equals: SettingValue | SettingValue[] };

export type SettingDef = {
  key: string;
  group: string;
  label: string;
  help: string;
  type: SettingType;
  value: SettingValue;
  is_set?: boolean;
  default: SettingValue;
  source: "default" | "config" | "environment";
  advanced: boolean;
  applies: "restart" | "session";
  choices?: Array<{ value: string; label: string }> | null;
  min?: number | null;
  max?: number | null;
  min_exclusive?: boolean;
  step?: number | null;
  unit?: string | null;
  visible_when?: VisibleWhen | null;
};

export type SettingsGroup = { id: string; title: string; description?: string };

export type SettingsPayload = {
  groups: SettingsGroup[];
  settings: SettingDef[];
  restart_pending: boolean;
};

export type TestResult = { ok: boolean; message: string; latency_ms?: number | null };
/** `skipped` entries read "NAME (reason)". */
export type ImportResult = { imported: string[]; copied: string[]; skipped: string[]; restart_pending?: boolean };

/** A failed request, carrying the status and the parsed body when it was JSON. */
export class ApiError extends Error {
  constructor(public status: number, public body: unknown, message: string) {
    super(message);
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(url, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new ApiError(0, null, "The captions server did not answer.");
  }
  const text = await r.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!r.ok) {
    throw new ApiError(r.status, parsed, errorMessage(r.status, parsed, text));
  }
  return parsed as T;
}

/** One plain sentence for a failed request. */
export function errorMessage(status: number, body: unknown, text = ""): string {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    if (typeof b.error === "string" && b.error) return b.error;
    if (typeof b.message === "string" && b.message) return b.message;
    if (b.errors && typeof b.errors === "object") {
      const n = Object.keys(b.errors as object).length;
      return n === 1 ? "One setting needs attention." : `${n} settings need attention.`;
    }
  }
  if (status === 403) return "This page can only change settings from the machine running the captions server.";
  if (status === 404) return "This version of the captions server does not have that feature.";
  return text.trim() || `Request failed (${status}).`;
}

export const appApi = {
  app:            () => call<AppInfo>("GET", "/api/app"),
  settings:       () => call<SettingsPayload>("GET", "/api/settings"),
  saveSettings:   (values: Record<string, SettingValue>) =>
                    call<SettingsPayload>("PUT", "/api/settings", { values }),
  testKey:        (service: "sarvam" | "gemini", key?: string) =>
                    call<TestResult>("POST", "/api/settings/test", key ? { service, key } : { service }),
  importFrom:     (path: string) => call<ImportResult>("POST", "/api/settings/import", { path }),
  completeOnboarding: () => call<{ ok: boolean }>("POST", "/api/app/onboarding-complete"),
  // The level meter without a capture: opens the device and broadcasts
  // `level` frames on /ws. The server stops it itself on Start.
  monitorStart:   (device: string) => call<{ ok: boolean }>("POST", "/api/monitor/start", { device }),
  monitorStop:    () => call<{ ok: boolean }>("POST", "/api/monitor/stop"),
};
