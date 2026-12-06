// The Preferences form, as pure functions over GET /api/settings.
//
// Nothing here knows which settings exist: the list is the server's, so a
// setting added to app_config.py appears in Preferences without a UI change.
// Pure so the rules that decide what an operator can see and what gets
// written — visibility, staging, reset, the PUT body — run under plain node.

import type { SettingDef, SettingValue, SettingsGroup, VisibleWhen } from "./app-api";

/**
 * Staged edits, by key. A value means "write this"; `null` means "reset to
 * default". A key that is absent is untouched.
 *
 * For a secret, the staged value is the new secret itself, and it is held only
 * here until Save — the server never sends a secret back.
 */
export type Draft = Record<string, SettingValue>;

/** What the form shows for a setting: the staged value if any, else the server's. */
export function effectiveValue(def: SettingDef, draft: Draft): SettingValue {
  if (Object.prototype.hasOwnProperty.call(draft, def.key)) {
    const v = draft[def.key];
    return v === null ? def.default : v;
  }
  return def.value ?? def.default;
}

/** Whether a setting has been staged. */
export function isStaged(def: SettingDef, draft: Draft): boolean {
  return Object.prototype.hasOwnProperty.call(draft, def.key);
}

/** Read-only because the process environment sets it. */
export function isLocked(def: SettingDef): boolean {
  return def.source === "environment";
}

function matches(actual: SettingValue, expected: SettingValue | SettingValue[]): boolean {
  const list = Array.isArray(expected) ? expected : [expected];
  return list.some((e) => String(e) === String(actual));
}

/**
 * Whether `def` should be shown, given the others and what is staged.
 *
 * Evaluated against the EFFECTIVE value, so choosing "Gemini Live" for
 * listening reveals its model setting before Save, not after. A condition that
 * names a key the server did not send shows the setting: hiding a control
 * because of a rule nobody can see is worse than showing one too many.
 */
export function isVisible(def: SettingDef, all: SettingDef[], draft: Draft): boolean {
  const rule: VisibleWhen | null | undefined = def.visible_when;
  if (!rule || !rule.key) return true;
  const other = all.find((s) => s.key === rule.key);
  if (!other) return true;
  const actual = effectiveValue(other, draft);
  if ("equals" in rule) return matches(actual, rule.equals);
  if ("not_equals" in rule) return !matches(actual, rule.not_equals);
  return true;
}

/**
 * Stage a value. Staging the value the server already holds un-stages it, so
 * typing a change and typing it back leaves nothing to save.
 */
export function stage(draft: Draft, def: SettingDef, value: SettingValue): Draft {
  if (isLocked(def)) return draft;
  const next = { ...draft };
  if (def.type === "secret") {
    if (value === "" || value === null) delete next[def.key];
    else next[def.key] = value;
    return next;
  }
  const baseline = def.value ?? def.default;
  if (String(baseline) === String(value)) delete next[def.key];
  else next[def.key] = value;
  return next;
}

/**
 * Reset to default: stage `null` — unless the setting is already at its
 * default from nowhere, in which case there is nothing to write.
 */
export function stageReset(draft: Draft, def: SettingDef): Draft {
  if (isLocked(def)) return draft;
  const next = { ...draft };
  if (def.source === "default" && !(def.type === "secret" && def.is_set)) {
    delete next[def.key];
  } else {
    next[def.key] = null;
  }
  return next;
}

/** Drop a staged edit. */
export function unstage(draft: Draft, key: string): Draft {
  if (!Object.prototype.hasOwnProperty.call(draft, key)) return draft;
  const next = { ...draft };
  delete next[key];
  return next;
}

/** Whether "Reset to default" means anything for this setting right now. */
export function canReset(def: SettingDef, draft: Draft): boolean {
  if (isLocked(def)) return false;
  if (isStaged(def, draft)) return draft[def.key] !== null;
  if (def.type === "secret") return !!def.is_set && def.source === "config";
  return def.source === "config";
}

/** The PUT body. Only staged keys, and never a hidden setting's stale edit. */
export function putBody(draft: Draft, all: SettingDef[]): { values: Record<string, SettingValue> } {
  const values: Record<string, SettingValue> = {};
  for (const [k, v] of Object.entries(draft)) {
    const def = all.find((s) => s.key === k);
    if (!def || isLocked(def)) continue;
    values[k] = v;
  }
  return { values };
}

/** Staged keys whose change only applies after an engine restart. */
export function restartKeys(draft: Draft, all: SettingDef[]): string[] {
  return Object.keys(draft).filter((k) => all.find((s) => s.key === k)?.applies === "restart");
}

/**
 * Per-field messages from a refused PUT: `400 { errors: { KEY: "message" } }`.
 * Anything else yields none, and the caller shows the general message.
 */
export function fieldErrors(body: unknown): Record<string, string> {
  if (!body || typeof body !== "object") return {};
  const errs = (body as { errors?: unknown }).errors;
  if (!errs || typeof errs !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(errs as Record<string, unknown>)) {
    if (typeof v === "string" && v) out[k] = asSentence(v);
    else if (v != null) out[k] = asSentence(String(v));
  }
  return out;
}

/** "must be more than 0" reads as "Must be more than 0." beside a field. */
export function asSentence(msg: string): string {
  const t = msg.trim();
  if (!t) return t;
  const first = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?)]$/.test(first) ? first : `${first}.`;
}

/**
 * Turn what was typed into a value for the setting, or say why it cannot be.
 *
 * Client-side checks are a courtesy that saves a round trip; the server
 * validates everything again and its answer is the one that counts.
 */
export function parseInput(def: SettingDef, raw: string): { value: SettingValue; error?: string } {
  const unit = def.unit ? ` ${def.unit}` : "";
  if (def.type === "int" || def.type === "float") {
    const t = raw.trim();
    if (t === "") return { value: null, error: "Enter a number." };
    const n = Number(t);
    if (!Number.isFinite(n)) return { value: raw, error: "Enter a number." };
    if (def.type === "int" && !Number.isInteger(n)) return { value: raw, error: "Enter a whole number." };
    if (def.min != null && def.min_exclusive && n <= def.min) return { value: n, error: `More than ${def.min}${unit}.` };
    if (def.min != null && n < def.min) return { value: n, error: `At least ${def.min}${unit}.` };
    if (def.max != null && n > def.max) return { value: n, error: `At most ${def.max}${unit}.` };
    return { value: n };
  }
  if (def.type === "color") {
    const t = raw.trim();
    if (t && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(t) && !/^[a-z]+$/i.test(t)) {
      return { value: raw, error: "Use a colour like #FF8C00." };
    }
    return { value: t };
  }
  return { value: raw };
}

/** Lower-cased words a search can match: label, help, key, group title. */
function haystack(def: SettingDef, groups: SettingsGroup[]): string {
  const g = groups.find((x) => x.id === def.group);
  return [def.label, def.help, def.key, g?.title ?? "", def.unit ?? ""].join(" ").toLowerCase();
}

/** Every search word appears somewhere in the setting's text. */
export function matchesSearch(def: SettingDef, query: string, groups: SettingsGroup[] = []): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const h = haystack(def, groups);
  return words.every((w) => h.includes(w));
}

export type FilterOptions = {
  query: string;
  showAdvanced: boolean;
  group?: string | null;
  draft: Draft;
};

/**
 * The settings to render, in server order.
 *
 * A search crosses groups (that is what search is for) and also reaches
 * advanced settings, because a person typing the name of one is looking for
 * it. A setting with a staged edit or a field error stays visible even when
 * advanced is off, so nothing unsaved is ever hidden.
 */
export function visibleSettings(
  all: SettingDef[],
  groups: SettingsGroup[],
  opts: FilterOptions,
  errors: Record<string, string> = {},
): SettingDef[] {
  const searching = opts.query.trim() !== "";
  return all.filter((def) => {
    if (!isVisible(def, all, opts.draft)) return false;
    const pinned = isStaged(def, opts.draft) || !!errors[def.key];
    if (searching) return matchesSearch(def, opts.query, groups);
    if (opts.group && def.group !== opts.group) return false;
    if (def.advanced && !opts.showAdvanced && !pinned) return false;
    return true;
  });
}

/** Groups in server order, with how many settings each would show. */
export function groupSummaries(
  all: SettingDef[],
  groups: SettingsGroup[],
  opts: Omit<FilterOptions, "group" | "query">,
  errors: Record<string, string> = {},
): Array<SettingsGroup & { count: number; staged: number; errors: number }> {
  const known = new Set(groups.map((g) => g.id));
  const extra = Array.from(new Set(all.map((s) => s.group).filter((g) => !known.has(g))))
    .map((id) => ({ id, title: id.charAt(0).toUpperCase() + id.slice(1) }));
  return [...groups, ...extra].map((g) => {
    const inGroup = visibleSettings(all, groups, { ...opts, query: "", group: g.id }, errors);
    return {
      ...g,
      count: inGroup.length,
      staged: all.filter((s) => s.group === g.id && isStaged(s, opts.draft)).length,
      errors: all.filter((s) => s.group === g.id && errors[s.key]).length,
    };
  });
}

/** How the "Default: …" hint reads for a setting. */
export function describeDefault(def: SettingDef): string | null {
  if (def.type === "secret") return null;
  if (def.default === null || def.default === undefined || def.default === "") return "Default: none";
  if (def.type === "bool") return `Default: ${def.default ? "on" : "off"}`;
  if (def.type === "enum") {
    const c = def.choices?.find((x) => String(x.value) === String(def.default));
    return `Default: ${c ? c.label : String(def.default)}`;
  }
  return `Default: ${String(def.default)}${def.unit ? ` ${def.unit}` : ""}`;
}

/**
 * A setting's help as a lead sentence and the rest, for a "More" disclosure.
 *
 * A sentence ends at . ! or ? followed by a space and a capital, a digit or an
 * opening quote, so "1.2 s", "gemini-2.5-flash", "e.g. this" and a URL stay
 * whole. A lead that would leave only a scrap behind keeps it.
 */
export function splitHelp(text: string): { lead: string; rest: string } {
  const t = (text || "").trim();
  const m = /[.!?](?=\s+["“(A-Z0-9])/.exec(t);
  if (!m) return { lead: t, rest: "" };
  const cut = m.index + 1;
  const lead = t.slice(0, cut).trim();
  const rest = t.slice(cut).trim();
  if (rest.length < 24) return { lead: t, rest: "" };
  return { lead, rest };
}

/** True when a search would only match inside the hidden part of the help. */
export function searchNeedsHelpOpen(def: SettingDef, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length || !def.help) return false;
  const { lead, rest } = splitHelp(def.help);
  if (!rest) return false;
  const shown = [def.label, lead, def.key, def.unit ?? ""].join(" ").toLowerCase();
  const hidden = rest.toLowerCase();
  return words.some((w) => !shown.includes(w) && hidden.includes(w));
}
