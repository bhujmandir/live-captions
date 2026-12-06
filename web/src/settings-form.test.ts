import { describe, it, expect } from "vitest";
import type { SettingDef, SettingsGroup } from "./app-api";
import {
  effectiveValue, isVisible, stage, stageReset, unstage, canReset, putBody, restartKeys,
  fieldErrors, parseInput, matchesSearch, visibleSettings, groupSummaries, describeDefault,
  isLocked, asSentence, splitHelp, searchNeedsHelpOpen, type Draft,
} from "./settings-form";

function def(p: Partial<SettingDef> & { key: string }): SettingDef {
  return {
    group: "services", label: p.key, help: "", type: "string", value: null, default: null,
    source: "default", advanced: false, applies: "restart", ...p,
  };
}

const groups: SettingsGroup[] = [
  { id: "services", title: "Services & keys" },
  { id: "assembly", title: "Caption assembly" },
];

const SPEECH = def({
  key: "CAPTION_SPEECH", type: "enum", value: "sarvam", default: "sarvam",
  choices: [{ value: "sarvam", label: "Sarvam" }, { value: "gemini", label: "Gemini Live" }],
});
const LIVE_MODEL = def({
  key: "GEMINI_LIVE_MODEL", value: "m1", default: "m1",
  visible_when: { key: "CAPTION_SPEECH", equals: "gemini" },
});
const QUIET = def({
  key: "CAPTION_SENTENCE_QUIET_SEC", group: "assembly", type: "float", value: 2.5, default: 2.5,
  min: 0.5, max: 10, unit: "s", label: "Quiet before release", help: "Silence after which the speaker has stopped",
  advanced: true, applies: "session",
});
const SARVAM = def({ key: "SARVAM_API_KEY", type: "secret", is_set: true, source: "config", label: "Sarvam API key" });
const ENVY = def({ key: "APP_NAME", value: "From env", default: "Live Captions", source: "environment", label: "App name" });
const ALL = [SPEECH, LIVE_MODEL, QUIET, SARVAM, ENVY];

describe("effectiveValue", () => {
  it("is the server value when nothing is staged", () => {
    expect(effectiveValue(QUIET, {})).toBe(2.5);
  });
  it("is the staged value when staged", () => {
    expect(effectiveValue(QUIET, { CAPTION_SENTENCE_QUIET_SEC: 3 })).toBe(3);
  });
  it("is the default when a reset is staged", () => {
    const d = def({ key: "X", value: "custom", default: "base", source: "config" });
    expect(effectiveValue(d, { X: null })).toBe("base");
  });
});

describe("visible_when", () => {
  it("hides a dependent setting until its condition holds", () => {
    expect(isVisible(LIVE_MODEL, ALL, {})).toBe(false);
  });
  it("follows the STAGED value, before Save", () => {
    expect(isVisible(LIVE_MODEL, ALL, { CAPTION_SPEECH: "gemini" })).toBe(true);
  });
  it("accepts a list of values as any-of", () => {
    const d = def({ key: "Y", visible_when: { key: "CAPTION_SPEECH", equals: ["gemini", "sarvam"] } });
    expect(isVisible(d, ALL, {})).toBe(true);
  });
  it("supports not_equals", () => {
    const d = def({ key: "Y", visible_when: { key: "CAPTION_SPEECH", not_equals: "sarvam" } });
    expect(isVisible(d, ALL, {})).toBe(false);
    expect(isVisible(d, ALL, { CAPTION_SPEECH: "gemini" })).toBe(true);
  });
  it("follows an on/off switch (the translator's keep-up settings)", () => {
    const sw = def({ key: "TRANSLATE_KEEP_UP", type: "bool", value: null, default: false });
    const hedge = def({ key: "GEMINI_HEDGE_SEC", visible_when: { key: "TRANSLATE_KEEP_UP", equals: true } });
    expect(isVisible(hedge, [sw, hedge], {})).toBe(false);
    expect(isVisible(hedge, [sw, hedge], { TRANSLATE_KEEP_UP: true })).toBe(true);
    expect(isVisible(hedge, [{ ...sw, value: true }, hedge], { TRANSLATE_KEEP_UP: false })).toBe(false);
  });
  it("shows a setting whose condition names a key the server did not send", () => {
    const d = def({ key: "Y", visible_when: { key: "NOPE", equals: "x" } });
    expect(isVisible(d, ALL, {})).toBe(true);
  });
  it("compares booleans by their text", () => {
    const flag = def({ key: "F", type: "bool", value: true, default: false, source: "config" });
    const dep = def({ key: "D", visible_when: { key: "F", equals: true } });
    expect(isVisible(dep, [flag, dep], {})).toBe(true);
    expect(isVisible(dep, [flag, dep], { F: false })).toBe(false);
  });
});

describe("staging", () => {
  it("stages a change", () => {
    expect(stage({}, QUIET, 3)).toEqual({ CAPTION_SENTENCE_QUIET_SEC: 3 });
  });
  it("un-stages a change typed back to what the server holds", () => {
    const d = stage({}, QUIET, 3);
    expect(stage(d, QUIET, 2.5)).toEqual({});
  });
  it("never stages a locked (environment) setting", () => {
    expect(isLocked(ENVY)).toBe(true);
    expect(stage({}, ENVY, "Other")).toEqual({});
    expect(stageReset({}, ENVY)).toEqual({});
  });
  it("stages a new secret, and an emptied secret field stages nothing", () => {
    expect(stage({}, SARVAM, "sk-new")).toEqual({ SARVAM_API_KEY: "sk-new" });
    expect(stage({ SARVAM_API_KEY: "sk-new" }, SARVAM, "")).toEqual({});
  });
  it("reset stages null for a value held in config", () => {
    const d = def({ key: "X", value: "custom", default: "base", source: "config" });
    expect(stageReset({}, d)).toEqual({ X: null });
  });
  it("reset of a setting already at its default stages nothing", () => {
    expect(stageReset({ CAPTION_SENTENCE_QUIET_SEC: 4 }, QUIET)).toEqual({});
  });
  it("reset of a stored secret stages null (clears it)", () => {
    expect(stageReset({}, SARVAM)).toEqual({ SARVAM_API_KEY: null });
  });
  it("unstage drops one key", () => {
    expect(unstage({ A: 1, B: 2 }, "A")).toEqual({ B: 2 });
  });
});

describe("canReset", () => {
  it("is false at default, true when held in config, false when locked", () => {
    expect(canReset(QUIET, {})).toBe(false);
    expect(canReset(def({ key: "X", source: "config", value: "a" }), {})).toBe(true);
    expect(canReset(ENVY, {})).toBe(false);
  });
  it("is false once a reset is already staged", () => {
    const d = def({ key: "X", source: "config", value: "a" });
    expect(canReset(d, { X: null })).toBe(false);
  });
});

describe("the PUT body", () => {
  it("carries only staged keys, with null for a reset", () => {
    const draft: Draft = { CAPTION_SENTENCE_QUIET_SEC: 3, SARVAM_API_KEY: null };
    expect(putBody(draft, ALL)).toEqual({ values: { CAPTION_SENTENCE_QUIET_SEC: 3, SARVAM_API_KEY: null } });
  });
  it("drops keys the server does not know and locked keys", () => {
    expect(putBody({ GHOST: 1, APP_NAME: "x" }, ALL)).toEqual({ values: {} });
  });
  it("names the staged keys that need a restart", () => {
    expect(restartKeys({ CAPTION_SPEECH: "gemini", CAPTION_SENTENCE_QUIET_SEC: 3 }, ALL))
      .toEqual(["CAPTION_SPEECH"]);
  });
});

describe("field errors from a refused save", () => {
  it("reads errors keyed by setting", () => {
    expect(fieldErrors({ errors: { GEMINI_MODEL: "Unknown model" } })).toEqual({ GEMINI_MODEL: "Unknown model." });
  });
  it("yields none for any other body", () => {
    expect(fieldErrors(null)).toEqual({});
    expect(fieldErrors({ error: "nope" })).toEqual({});
    expect(fieldErrors("text")).toEqual({});
  });
});

describe("parseInput", () => {
  it("checks numbers against min and max, naming the unit", () => {
    expect(parseInput(QUIET, "11").error).toBe("At most 10 s.");
    expect(parseInput(QUIET, "0.1").error).toBe("At least 0.5 s.");
    expect(parseInput(QUIET, "3")).toEqual({ value: 3 });
  });
  it("refuses a fraction for an int and text for a number", () => {
    const n = def({ key: "N", type: "int" });
    expect(parseInput(n, "2.5").error).toBe("Enter a whole number.");
    expect(parseInput(n, "abc").error).toBe("Enter a number.");
    expect(parseInput(n, "").error).toBe("Enter a number.");
  });
  it("checks colours loosely", () => {
    const c = def({ key: "C", type: "color" });
    expect(parseInput(c, "#FF8C00")).toEqual({ value: "#FF8C00" });
    expect(parseInput(c, "#ab").error).toBeTruthy();   // two hex digits: not a colour
  });
});

describe("search and filtering", () => {
  it("matches label, help, key and group title, every word", () => {
    expect(matchesSearch(QUIET, "quiet", groups)).toBe(true);
    expect(matchesSearch(QUIET, "speaker stopped", groups)).toBe(true);
    expect(matchesSearch(QUIET, "assembly", groups)).toBe(true);
    expect(matchesSearch(QUIET, "sentence_quiet", groups)).toBe(true);
    expect(matchesSearch(QUIET, "quiet gemini", groups)).toBe(false);
  });
  it("hides advanced settings unless asked, but never a staged one", () => {
    const base = { query: "", showAdvanced: false, group: "assembly", draft: {} };
    expect(visibleSettings(ALL, groups, base)).toEqual([]);
    expect(visibleSettings(ALL, groups, { ...base, showAdvanced: true })).toEqual([QUIET]);
    expect(visibleSettings(ALL, groups, { ...base, draft: { CAPTION_SENTENCE_QUIET_SEC: 3 } })).toEqual([QUIET]);
  });
  it("keeps a setting with a field error visible", () => {
    const base = { query: "", showAdvanced: false, group: "assembly", draft: {} };
    expect(visibleSettings(ALL, groups, base, { CAPTION_SENTENCE_QUIET_SEC: "bad" })).toEqual([QUIET]);
  });
  it("search crosses groups and reaches advanced settings", () => {
    const r = visibleSettings(ALL, groups, { query: "quiet", showAdvanced: false, group: "services", draft: {} });
    expect(r).toEqual([QUIET]);
  });
  it("search still respects visible_when", () => {
    const r = visibleSettings(ALL, groups, { query: "GEMINI_LIVE", showAdvanced: true, draft: {} });
    expect(r).toEqual([]);
  });
  it("summarises groups, including ones the server did not describe", () => {
    const stray = def({ key: "Z", group: "misc" });
    const s = groupSummaries([...ALL, stray], groups, { showAdvanced: false, draft: {} });
    expect(s.map((g) => [g.id, g.count])).toEqual([["services", 3], ["assembly", 0], ["misc", 1]]);
  });
});

describe("describeDefault", () => {
  it("reads naturally per type", () => {
    expect(describeDefault(QUIET)).toBe("Default: 2.5 s");
    expect(describeDefault(SPEECH)).toBe("Default: Sarvam");
    expect(describeDefault(def({ key: "B", type: "bool", default: true }))).toBe("Default: on");
    expect(describeDefault(SARVAM)).toBe(null);
    expect(describeDefault(def({ key: "E" }))).toBe("Default: none");
  });
});

describe("server messages and exclusive minimums", () => {
  it("turns a server fragment into a sentence", () => {
    expect(fieldErrors({ errors: { A: "must be more than 0" } })).toEqual({ A: "Must be more than 0." });
    expect(asSentence("Already a sentence.")).toBe("Already a sentence.");
  });
  it("refuses the minimum itself when it is exclusive", () => {
    const def = { key: "Q", group: "g", label: "Q", help: "", type: "float", value: 2.5, default: 2.5,
      source: "default", advanced: false, applies: "restart", min: 0, min_exclusive: true, unit: "s" } as SettingDef;
    expect(parseInput(def, "0").error).toBe("More than 0 s.");
    expect(parseInput(def, "0.1").error).toBeUndefined();
  });
});


describe("help disclosure", () => {
  it("splits at the first real sentence end", () => {
    const h = "Silence after which the speaker has stopped. 1.2 s released mid-sentence almost every time on a real reading.";
    expect(splitHelp(h)).toEqual({
      lead: "Silence after which the speaker has stopped.",
      rest: "1.2 s released mid-sentence almost every time on a real reading.",
    });
  });
  it("does not split inside numbers, model names or URLs", () => {
    const h = "The text translation model. gemini-2.5-flash has been withdrawn and returns 404.";
    expect(splitHelp(h).lead).toBe(h);
    const u = "Get one at https://dashboard.sarvam.ai/. Needed unless Gemini does the listening, which is rare.";
    expect(splitHelp(u).lead).toBe("Get one at https://dashboard.sarvam.ai/.");
  });
  it("keeps a short tail rather than hiding a scrap", () => {
    expect(splitHelp("Only used with --propresenter. Rarely.")).toEqual({ lead: "Only used with --propresenter. Rarely.", rest: "" });
  });
  it("opens the help when a search matches only the hidden part", () => {
    const d = def({ key: "CAPTION_SENTENCE_QUIET_SEC", label: "Quiet time",
      help: "Silence after which the speaker has stopped. 1.2 s released mid-sentence almost every time on a real reading." });
    expect(searchNeedsHelpOpen(d, "mid-sentence")).toBe(true);
    expect(searchNeedsHelpOpen(d, "silence")).toBe(false);
    expect(searchNeedsHelpOpen(d, "")).toBe(false);
  });
});
