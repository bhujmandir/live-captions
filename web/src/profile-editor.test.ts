import { describe, it, expect } from "vitest";
import { create } from "zustand";
import {
  effectiveProfile, unsavedKeys, loadProfileInto, describeKeys, slugifyProfileName, freeCopyName,
} from "./profile-editor";
import { DEFAULTS, PROFILE_KEYS, profileSettings } from "./settings";
import { captionStore } from "./store";
import { handleWsMessage, setApplyOnThisSurfaceForTest } from "./api";

describe("unsaved changes", () => {
  it("compare what an overlay would show, so a partial profile is not 'changed' by its defaults", () => {
    // The built-in hall names a handful of settings; the rest are the defaults.
    const saved = effectiveProfile({ fontSize: 64, lines: 2 });
    const editing = loadProfileInto(DEFAULTS, { fontSize: 64, lines: 2 });
    expect(unsavedKeys(editing, saved)).toEqual([]);
  });

  it("name every display setting that differs, and nothing else", () => {
    const saved = effectiveProfile({ fontSize: 64 });
    const editing = { ...loadProfileInto(DEFAULTS, { fontSize: 64 }), fontSize: 70, textBgOpacity: 0.5,
      source: "hi-IN", sarvamModel: "other" };
    expect(unsavedKeys(editing, saved).sort()).toEqual(["fontSize", "textBgOpacity"]);
  });

  it("are none while no profile is open", () => {
    expect(unsavedKeys({ ...DEFAULTS, fontSize: 99 }, null)).toEqual([]);
  });
});

describe("loading a profile", () => {
  it("replaces every display setting and keeps the language and speech settings", () => {
    const current = { ...DEFAULTS, fontSize: 99, bg: "#ff0000", source: "hi-IN", target: "en-IN", sarvamForceFlushSec: 7 };
    const next = loadProfileInto(current, { lines: 3 });
    expect(next.lines).toBe(3);
    expect(next.fontSize).toBe(DEFAULTS.fontSize);
    expect(next.bg).toBe(DEFAULTS.bg);
    expect([next.source, next.sarvamForceFlushSec]).toEqual(["hi-IN", 7]);
  });

  it("is what would be saved back, unchanged", () => {
    const raw = { lines: 3, fontSize: 70, bgImage: "0123456789abcdef.png", bgImageFit: "contain" };
    const next = loadProfileInto(DEFAULTS, raw);
    expect(profileSettings(next)).toEqual(effectiveProfile(raw));
    expect(Object.keys(effectiveProfile(raw)).sort()).toEqual([...PROFILE_KEYS].sort());
  });
});

describe("names", () => {
  it("say each changed thing once, in plain words", () => {
    expect(describeKeys(["fontSize"])).toBe("text size");
    expect(describeKeys(["areaX", "areaY", "textBgOpacity", "panelFixed", "lineMinDwellSec"]))
      .toBe("position, panel and timing");
    expect(describeKeys([])).toBe("");
  });

  it("are made from what was typed", () => {
    expect(slugifyProfileName("  Side Screen 2 ")).toBe("side-screen-2");
    expect(slugifyProfileName("Hall_Main!!")).toBe("hall-main");
    expect(slugifyProfileName("--x")).toBe("x");
    expect(slugifyProfileName("a".repeat(40)).length).toBe(32);
  });

  it("for a copy, are never one already taken", () => {
    expect(freeCopyName("hall", ["hall"])).toBe("hall-copy");
    expect(freeCopyName("hall", ["hall", "hall-copy", "hall-copy-2"])).toBe("hall-copy-3");
  });
});

describe("undo on the Appearance page", () => {
  const fresh = () => create(captionStore);

  it("undoes the last change on the first press", () => {
    // It used to record the state AFTER each change, so the first Undo
    // restored what was already on screen and did nothing.
    const store = fresh();
    const start = store.getState().settings.fontSize;
    store.getState().updateSettings({ fontSize: start + 10 });
    store.getState().commitSettings();
    store.getState().undoSettings();
    expect(store.getState().settings.fontSize).toBe(start);
    store.getState().redoSettings();
    expect(store.getState().settings.fontSize).toBe(start + 10);
  });

  it("never moves the language pair", () => {
    const store = fresh();
    store.getState().updateSettings({ fontSize: 80 });
    store.getState().commitSettings();
    store.getState().setLangs("hi-IN", "en-IN");
    store.getState().undoSettings();
    expect(store.getState().settings.source).toBe("hi-IN");
    expect(store.getState().settings.fontSize).not.toBe(80);
  });

  it("starts afresh for each profile opened", () => {
    const store = fresh();
    store.getState().updateSettings({ fontSize: 80 });
    store.getState().commitSettings();
    store.getState().openProfile("hall", { fontSize: 64 }, "load");
    expect(store.getState().settings.fontSize).toBe(64);
    store.getState().undoSettings();
    expect(store.getState().settings.fontSize).toBe(64);
  });
});

describe("the on-air message", () => {
  it("replaces an overlay's settings with the saved profile", () => {
    const store = fresh();
    setApplyOnThisSurfaceForTest(() => true);
    try {
      handleWsMessage({
        type: "profile_apply", name: "hall", source: "saved",
        settings: { fontSize: 77, bgImage: "0123456789abcdef.png" }, default: false,
      }, store);
    } finally {
      setApplyOnThisSurfaceForTest(() => false);
    }
    expect(store.getState().settings.fontSize).toBe(77);
    expect(store.getState().settings.bgImage).toBe("0123456789abcdef.png");
  });

  it("is ignored by a surface it is not for", () => {
    const store = fresh();
    const before = store.getState().settings;
    setApplyOnThisSurfaceForTest(() => false);
    handleWsMessage({ type: "profile_apply", name: "hall", source: "saved", settings: { fontSize: 77 } }, store);
    expect(store.getState().settings).toBe(before);
  });

  function fresh() { return create(captionStore); }
});
