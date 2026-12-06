// The arithmetic behind editing a caption profile on the Appearance page.
//
// The page always edits ONE profile. What is on the stage is a working copy
// (`settings`, kept in this browser), and what is saved is the profile on the
// server. "Unsaved changes" is the difference between the two, measured the
// way an overlay would see it: a profile is partial (the built-in `hall` names
// seven settings), and an overlay loading it shows the defaults under it. So
// both sides are compared as the full set of display settings an overlay
// would end up with, never as the raw objects.
//
// Pure and in its own file so it runs under plain node, like the rest of the
// rules that decide what the hall sees.

import {
  applyProfile, profileSettings, DEFAULTS, PROFILE_KEYS, inferLayoutPreset,
  type ProfileKey, type ProfileSettings, type Settings,
} from "./settings";

/** What an overlay loading `raw` would show, as the full set of profile keys. */
export function effectiveProfile(raw: Record<string, unknown> | null | undefined): ProfileSettings {
  return profileSettings(applyProfile({ ...DEFAULTS }, raw ?? null));
}

/** The keys where the working copy differs from the saved profile. Empty means saved. */
export function unsavedKeys(current: Settings, saved: ProfileSettings | null): ProfileKey[] {
  if (!saved) return [];
  const now = profileSettings(current);
  return PROFILE_KEYS.filter((k) => !sameValue(now[k], saved[k]));
}

/**
 * The working copy with a profile loaded into it: every display setting from
 * the profile (over the defaults, as an overlay would), everything else (the
 * language pair, the speech and audio settings) left as it was.
 */
export function loadProfileInto(current: Settings, raw: Record<string, unknown> | null | undefined): Settings {
  const next: Settings = { ...current, ...effectiveProfile(raw) } as Settings;
  next.layoutPreset = inferLayoutPreset(next);
  return next;
}

/** Plain-language names for the keys, for "Unsaved: size, panel". */
const KEY_LABELS: Record<ProfileKey, string> = {
  lines: "lines",
  areaX: "position", areaY: "position", areaW: "size of the area", areaH: "size of the area",
  blockEnabled: "reserved block", blockX: "reserved block", blockY: "reserved block",
  blockW: "reserved block", blockH: "reserved block",
  fontSize: "text size", fontWeight: "weight", fontFamily: "font",
  bg: "background", bgImage: "background picture", bgImageFit: "background picture",
  overlayFitWidth: "full width", textBgOpacity: "panel", panelFixed: "panel",
  aiLabel: "AI label", lineMinDwellSec: "timing", captionMaxDwellSec: "timing",
};

/** "text size, panel and timing" for the keys given, each named once. */
export function describeKeys(keys: ProfileKey[]): string {
  const names: string[] = [];
  for (const k of keys) {
    const n = KEY_LABELS[k];
    if (!names.includes(n)) names.push(n);
  }
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** A profile name built from what was typed: lower case, hyphens for spaces, the rest dropped. */
export function slugifyProfileName(typed: string): string {
  return typed
    .toLowerCase()
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 32);
}

/** A name not yet taken: `hall-copy`, `hall-copy-2`, … */
export function freeCopyName(base: string, taken: ReadonlyArray<string>): string {
  const stem = slugifyProfileName(`${base}-copy`).slice(0, 26) || "profile";
  if (!taken.includes(stem)) return stem;
  for (let i = 2; i < 1000; i++) {
    const n = `${stem}-${i}`;
    if (!taken.includes(n)) return n;
  }
  return stem;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-9;
  return a === b;
}
