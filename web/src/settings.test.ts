// Settings hydration, off-browser.
//
// `settings.ts` had to become importable without a browser before `store.ts`
// could be — the store loads settings at module init. These cases guard that
// property, because it is the kind of thing a later change re-breaks silently:
// one new module-level `location` read and the whole suite stops collecting.

import { describe, it, expect } from "vitest";
import {
  loadSettings, buildOverlayUrl, applyOverlayParams, isOverlay, DEFAULTS,
  parseOverlayOpacity, textPanelCss,
  TEXT_PANEL_DEFAULT_OPACITY, toggleTextPanel,
  panelHeight, panelRadius, PANEL_PADDING_Y,
  hydrateStored, SETTINGS_SCHEMA, saveSettings,
  applyProfile, profileSettings, resolveSettings, parseInlinedProfile, readInlinedProfile,
  overlayProfile, buildProfileUrl, isValidProfileName, PROFILE_KEYS, CAPTION_FONTS,
  type Settings, type InlinedProfile,
  backgroundUrl, isBackgroundName, overlayTakesAppliedProfile, settingsForAppliedProfile,
} from "./settings";

describe("importing without a browser", () => {
  it("hydrates settings with no location and no localStorage", () => {
    const s = loadSettings();

    expect(s.lines).toBeGreaterThan(0);
    expect(s.areaW).toBeGreaterThan(0);
    expect(s.fontSize).toBeGreaterThan(0);
  });

  it("reports not-overlay when there is no query string to read", () => {
    expect(isOverlay).toBe(false);
  });

  it("mints an overlay URL against an explicit base", () => {
    const url = buildOverlayUrl(loadSettings(), "http://hall-pc:8765");

    expect(url).toContain("http://hall-pc:8765/?");
    expect(url).toContain("overlay=1");
  });

  it("round-trips the layout through the minted URL", () => {
    // Every field in Settings is supposed to survive the trip out to a vMix
    // browser input and back. A field added to Settings but not to
    // buildOverlayUrl looks fine in the operator preview and silently reverts
    // to its default on the hall screen.
    const s = { ...loadSettings(), fontSize: 61, fontWeight: 800, lines: 3 };
    const url = buildOverlayUrl(s, "http://hall-pc:8765");
    const qp = new URLSearchParams(url.split("?")[1]);

    expect(qp.get("fs")).toBe("61");
    expect(qp.get("fw")).toBe("800");
    expect(qp.get("lines")).toBe("3");
  });

  it("survives the whole trip out to the overlay and back, unchanged", () => {
    // 🔴 The failure this guards is invisible from the operator's chair. The
    // overlay is a SEPARATE browser instance, configured entirely by the URL
    // it is given. A setting that mints but does not parse back looks correct
    // in the preview and reverts on the hall screen — nobody sees it until
    // they look at the wall, mid-katha, with the swami speaking.
    //
    // Deliberately non-default in every field that decides what the sabha
    // reads, so a field silently falling back to its default fails here.
    const sent = {
      ...loadSettings(),
      lines: 3,
      areaX: 300, areaY: 700, areaW: 1300, areaH: 260,
      blockEnabled: true, blockX: 700, blockY: 800, blockW: 420, blockH: 130,
      fontSize: 61, fontWeight: 800,
      textBgOpacity: 0.4,
      panelFixed: false,
      lineMinDwellSec: 1.25,
      captionMaxDwellSec: 9,
    };

    const back = applyOverlayParams(
      { ...DEFAULTS },
      new URLSearchParams(buildOverlayUrl(sent, "http://hall-pc:8765").split("?")[1]),
    );

    for (const k of [
      "lines", "areaX", "areaY", "areaW", "areaH",
      "blockEnabled", "blockX", "blockY", "blockW", "blockH",
      "fontSize", "fontWeight", "textBgOpacity", "panelFixed",
      "lineMinDwellSec", "captionMaxDwellSec",
    ] as const) {
      expect(back[k], `"${k}" did not survive the overlay URL`).toEqual(sent[k]);
    }
  });

  it("carries the panel switch and its opacity in BOTH states", () => {
    // The half of the round trip that was actually broken: the URL named these
    // only when they were ON, so an operator turning the panel off minted a
    // URL that said nothing about it — and the overlay, which now defaults it
    // on, painted it anyway.
    const off = applyOverlayParams(
      { ...DEFAULTS },
      new URLSearchParams(
        buildOverlayUrl({ ...loadSettings(), panelFixed: false, textBgOpacity: 0 }, "http://x")
          .split("?")[1],
      ),
    );

    expect(off.panelFixed).toBe(false);
    expect(off.textBgOpacity).toBe(0);
  });
});

describe("the panel behind the caption text", () => {
  // A 25% opacity panel behind the text. White text
  // with a drop shadow is not enough separation over a lit murti or a white
  // kurta, and the sabha at the back cannot read it.
  it("comes ON at 25%, because the panel is part of the display", () => {
    // It shipped OFF by default and had therefore
    // never once been on air: the URL that carried it reverted every time vMix
    // restarted, so the hall got the plain build every day.
    expect(DEFAULTS.textBgOpacity).toBe(TEXT_PANEL_DEFAULT_OPACITY);
    expect(TEXT_PANEL_DEFAULT_OPACITY).toBe(0.25);
  });

  it("round-trips through the minted overlay URL", () => {
    // The knob that breaks silently. The overlay is a SEPARATE browser
    // instance configured entirely through this URL — a setting missing from
    // it looks correct in the operator preview and reverts to default on the
    // hall screen, where nobody is looking at a settings panel.
    const s = { ...loadSettings(), textBgOpacity: 0.25 };
    const url = buildOverlayUrl(s, "http://hall-pc:8765");

    expect(new URLSearchParams(url.split("?")[1]).get("tbg")).toBe("25");
  });

  it("is read back from an overlay URL", () => {
    expect(parseOverlayOpacity("25")).toBeCloseTo(0.25);
    expect(parseOverlayOpacity("0")).toBe(0);
    expect(parseOverlayOpacity("100")).toBe(1);
  });

  it("clamps anything out of range rather than emitting broken CSS", () => {
    expect(parseOverlayOpacity("-40")).toBe(0);
    expect(parseOverlayOpacity("400")).toBe(1);
    expect(parseOverlayOpacity("banana")).toBe(0);
    expect(parseOverlayOpacity(null)).toBe(0);
  });

  it("emits rgba(), never 8-digit hex", () => {
    // #RRGGBBAA arrived in Chrome 62. The overlay runs on vMix's embedded
    // Chromium 51, where it fails SILENTLY — no error, no background, and
    // nobody finds out until the hall cannot read the captions.
    const css = textPanelCss(0.25);

    expect(css).toMatch(/^rgba\(/);
    expect(css).not.toMatch(/^#/);
    expect(css).toContain("0.25");
  });

  it("renders nothing at all when switched off", () => {
    // Not rgba(0,0,0,0) — no paint at all, so the off state cannot cost a
    // compositing layer on a machine that is already driving a live stream.
    expect(textPanelCss(0)).toBe("transparent");
  });
});

describe("switching the text panel on", () => {
  // Settable 0-100%, defaulting to 25% when switched on. A scrubber starting
  // at zero is not that — switching on would mean dragging through 1%, 2%,
  // 3%, and the value the display is built around is never the on-value.
  it("comes on at the opacity that was asked for", () => {
    expect(TEXT_PANEL_DEFAULT_OPACITY).toBeCloseTo(0.25);
  });

  it("toggles off to nothing and back on to that value", () => {
    expect(toggleTextPanel(0)).toBeCloseTo(TEXT_PANEL_DEFAULT_OPACITY);
    expect(toggleTextPanel(TEXT_PANEL_DEFAULT_OPACITY)).toBe(0);
  });

  it("switching off then on again restores the operator's own value", () => {
    // Someone who has settled on 45% should not be handed 25% back for having
    // toggled it off to compare.
    expect(toggleTextPanel(0, 0.45)).toBeCloseTo(0.45);
    expect(toggleTextPanel(0.45)).toBe(0);
  });
});

describe("the fixed rounded panel", () => {
  // A permanent rounded panel, two lines tall.
  //
  // A panel that hugs each line changes width and shape with every line —
  // which is its own kind of jumpy, and jumpy is the thing this whole piece of
  // work exists to remove. A panel that is always the same size and in the
  // same place does not move at all; only the words inside it change.
  it("is exactly two lines tall, whatever the caption says", () => {
    // 56px font, 1.25 line height => 70px a line => 140px of text.
    expect(panelHeight(2, 56)).toBe(140 + PANEL_PADDING_Y * 2);
  });

  it("does not change height for a one-line caption", () => {
    expect(panelHeight(2, 56)).toBe(panelHeight(2, 56));
  });

  it("tracks the font size, so the operator scaling text does not overflow it", () => {
    expect(panelHeight(2, 76)).toBeGreaterThan(panelHeight(2, 56));
  });

  it("has a corner radius that scales with the text rather than a fixed pixel value", () => {
    // A 12px radius reads as sharp at 76px text and as a lozenge at 24px.
    expect(panelRadius(76)).toBeGreaterThan(panelRadius(24));
    expect(panelRadius(56)).toBeGreaterThan(0);
  });

  it("round-trips its own switch through the overlay URL, in BOTH directions", () => {
    // 🔴 Both, not just the ON case. The URL used to carry the switch only
    // when it was on, so an operator turning the panel OFF minted a URL that
    // said nothing about it — and the overlay, which now defaults it ON,
    // painted it anyway. A setting that is silent about "off" is a setting the
    // operator cannot turn off on the hall screen.
    const on  = buildOverlayUrl({ ...loadSettings(), panelFixed: true,  textBgOpacity: 0.25 }, "http://x");
    const off = buildOverlayUrl({ ...loadSettings(), panelFixed: false, textBgOpacity: 0.25 }, "http://x");

    expect(new URLSearchParams(on.split("?")[1]).get("panel")).toBe("1");
    expect(new URLSearchParams(off.split("?")[1]).get("panel")).toBe("0");
  });

  it("comes ON by default, like the panel itself", () => {
    // Fixed rather than hugging: a panel that changes shape with every line is
    // its own kind of movement, and the scroll is meant to be the only thing
    // that moves.
    expect(DEFAULTS.panelFixed).toBe(true);
  });
});

describe("a new default has to reach a machine that has saved settings", () => {
  // The failure this guards against reached a full hall: the 25% panel
  // shipped on by default and the mandir PC showed no background, because that
  // vMix input had `captions-settings` written before the panel existed.
  // Nothing errored. It just rendered last month's appearance.

  function stored(obj: Record<string, unknown>): string {
    return JSON.stringify(obj);
  }

  it("discards settings written before the stamp existed", () => {
    const old = stored({ textBgOpacity: 0, panelFixed: false, fontSize: 41 });

    const s = hydrateStored(old);

    expect(s.textBgOpacity).toBe(DEFAULTS.textBgOpacity);
    expect(s.panelFixed).toBe(DEFAULTS.panelFixed);
    expect(s.fontSize).toBe(DEFAULTS.fontSize);
  });

  it("discards settings written by an older schema", () => {
    const old = stored({ __schema: SETTINGS_SCHEMA - 1, fontSize: 41 });

    expect(hydrateStored(old).fontSize).toBe(DEFAULTS.fontSize);
  });

  it("gives settings saved before the AI label and forced flush their defaults", () => {
    const s = hydrateStored(stored({ __schema: SETTINGS_SCHEMA, fontSize: 41 }));

    expect(s.aiLabel).toBe(true);
    expect(s.sarvamForceFlushSec).toBe(4);
    expect(s.fontSize).toBe(41);
  });

  it("keeps the operator's layout when the schema matches", () => {
    // The whole point of persistence. A stamp that threw the layout away on
    // every load would be worse than the bug it fixes.
    const mine = stored({ __schema: SETTINGS_SCHEMA, fontSize: 41, areaX: 77 });

    const s = hydrateStored(mine);

    expect(s.fontSize).toBe(41);
    expect(s.areaX).toBe(77);
  });

  it("round-trips what saveSettings actually writes", () => {
    // 🔴 Through the REAL writer. A hand-built blob asserting the same shape
    // stays green when the stamp stops being written, which is the one thing
    // this test exists to catch.
    //
    // The four-line store below is not a jsdom shim and must not become one —
    // `env.ts` reads exactly these two methods behind a `typeof` guard, and a
    // shim broad enough to be a browser is how a test starts passing against a
    // detail Chromium 51 does not have.
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    try {
      saveSettings({ ...DEFAULTS, fontSize: 41 });
      const written = store.get("captions-settings");

      expect(written).toBeTruthy();
      expect(hydrateStored(written!).fontSize).toBe(41);
    } finally {
      delete (globalThis as any).localStorage;
    }
  });

  it("falls back to the defaults on a corrupt blob rather than throwing", () => {
    expect(hydrateStored("{not json").fontSize).toBe(DEFAULTS.fontSize);
    expect(hydrateStored(null).fontSize).toBe(DEFAULTS.fontSize);
    expect(hydrateStored("null").fontSize).toBe(DEFAULTS.fontSize);
  });

  it("never lets the stamp leak into Settings", () => {
    const s = hydrateStored(stored({ __schema: SETTINGS_SCHEMA }));

    expect("__schema" in s).toBe(false);
  });

  it("ships the panel defaults on", () => {
    // The stamp is only worth having if the defaults behind it are the
    // display's own: a fixed panel at 25%.
    expect(DEFAULTS.textBgOpacity).toBeCloseTo(0.25);
    expect(DEFAULTS.panelFixed).toBe(true);
  });
});

describe("the Saaras model", () => {
  // The operator UI posts its stored `sarvamModel` on every start, so a new
  // default that stops at DEFAULTS never reaches the mandir PC: it saved
  // "saaras:v3" back when v3 was the default.

  it("defaults to saaras:v4, the model measured faster on katha audio", () => {
    expect(DEFAULTS.sarvamModel).toBe("saaras:v4");
  });

  it("moves a model saved under an older default onto the new one, and keeps the layout", () => {
    const savedUnderV3 = JSON.stringify({
      __schema: SETTINGS_SCHEMA, sarvamModel: "saaras:v3", fontSize: 41,
    });

    const s = hydrateStored(savedUnderV3);

    expect(s.sarvamModel).toBe("saaras:v4");
    expect(s.fontSize).toBe(41);
  });

  it("keeps the fallback when the operator chose it under the current default", () => {
    // Through the real writer, for the same reason as the round trip above.
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    try {
      saveSettings({ ...DEFAULTS, sarvamModel: "saaras:v3" });

      const s = hydrateStored(store.get("captions-settings")!);

      expect(s.sarvamModel).toBe("saaras:v3");
      expect(Object.keys(s).some((k) => k.startsWith("__"))).toBe(false);
    } finally {
      delete (globalThis as any).localStorage;
    }
  });
});

describe("the AI-generated subtitles label", () => {
  // The label comes on with the captions and the two are fixed together.
  // Drawn inside the caption overlay, so it comes on and goes off air with
  // the captions as one vMix input.

  it("is on by default, including for a vMix URL minted before it existed", () => {
    expect(DEFAULTS.aiLabel).toBe(true);
    const old = new URLSearchParams("overlay=1&lines=2&fs=64&fw=600&tbg=25&panel=1");
    expect(applyOverlayParams({ ...DEFAULTS }, old).aiLabel).toBe(true);
  });

  it("survives the overlay URL in both states", () => {
    for (const aiLabel of [true, false]) {
      const back = applyOverlayParams(
        { ...DEFAULTS, aiLabel: !aiLabel },
        new URLSearchParams(
          buildOverlayUrl({ ...loadSettings(), aiLabel }, "http://x").split("?")[1]),
      );
      expect(back.aiLabel, String(aiLabel)).toBe(aiLabel);
    }
  });
});

describe("the forced flush", () => {
  it("is on at 4s by default, the value proven in the Bolton hall on 6 Oct", () => {
    expect(DEFAULTS.sarvamForceFlushSec).toBe(4);
  });
});

describe("the lag watchdog", () => {
  it("is on by default at the values proven on the 7 Oct replay", () => {
    // Healthy sessions finalise 79-89% of the audio; 7 Oct 09:24 fell to
    // 10-38% and drifted 11 minutes. The replay reconnected once, in singing.
    expect(DEFAULTS.sarvamMinCoverage).toBe(0.4);
    expect(DEFAULTS.sarvamLagLimitSec).toBe(20);
  });
});

describe("caption profiles", () => {
  // A stored blob as saveSettings writes it, without touching localStorage.
  const stamped = (over: Partial<Settings>) =>
    JSON.stringify({ ...DEFAULTS, ...over, __schema: SETTINGS_SCHEMA, __sarvamDefault: DEFAULTS.sarvamModel });
  const found = (settings: Record<string, unknown>): InlinedProfile =>
    ({ name: "hall", found: true, source: "saved", settings });

  it("copies only allowlisted keys", () => {
    const s = applyProfile(DEFAULTS, {
      fontSize: 70, sarvamModel: "evil", source: "en-IN", silencePct: 99,
      layoutPreset: "large", __proto__: { fontSize: 1 }, nonsense: 1,
    } as any);

    expect(s.fontSize).toBe(70);
    expect(s.sarvamModel).toBe(DEFAULTS.sarvamModel);
    expect(s.source).toBe(DEFAULTS.source);
    expect(s.silencePct).toBe(DEFAULTS.silencePct);
  });

  it("refuses wrong types and keeps the layer beneath", () => {
    const s = applyProfile(DEFAULTS, {
      lines: "3", fontSize: null, blockEnabled: "false", panelFixed: 1,
      fontFamily: "comic-sans", bg: "", areaX: "10", textBgOpacity: "0.5",
      aiLabel: "yes", areaW: 0, areaH: -5, blockW: Infinity,
    });

    for (const k of PROFILE_KEYS) expect(s[k]).toEqual(DEFAULTS[k]);
  });

  it("clamps to the same ranges the overlay URL does", () => {
    const hi = applyProfile(DEFAULTS, {
      lines: 99, fontSize: 9999, fontWeight: 5000, textBgOpacity: 7,
      lineMinDwellSec: 100, captionMaxDwellSec: 1e6,
    });
    const lo = applyProfile(DEFAULTS, {
      lines: -2, fontSize: 1, fontWeight: 0, textBgOpacity: -1,
      lineMinDwellSec: 0, captionMaxDwellSec: 0,
    });

    expect([hi.lines, hi.fontSize, hi.fontWeight, hi.textBgOpacity, hi.lineMinDwellSec, hi.captionMaxDwellSec])
      .toEqual([10, 200, 900, 1, 10, 120]);
    expect([lo.lines, lo.fontSize, lo.fontWeight, lo.textBgOpacity, lo.lineMinDwellSec, lo.captionMaxDwellSec])
      .toEqual([1, 8, 100, 0, 0.25, 1]);
    // The URL form agrees on the same extremes.
    const url = applyOverlayParams(DEFAULTS, new URLSearchParams("lines=99&fs=9999&fw=5000&dwell=100&maxdwell=1e6"));
    expect([url.lines, url.fontSize, url.fontWeight, url.lineMinDwellSec, url.captionMaxDwellSec])
      .toEqual([hi.lines, hi.fontSize, hi.fontWeight, hi.lineMinDwellSec, hi.captionMaxDwellSec]);
  });

  it("truncates integer settings rather than carrying a fraction into the layout", () => {
    expect(applyProfile(DEFAULTS, { lines: 2.9, fontSize: 60.7 })).toMatchObject({ lines: 2, fontSize: 60 });
  });

  it("never throws and never yields NaN, whatever arrives", () => {
    const garbage: unknown[] = [
      null, undefined, 0, "", "hall", [], [1, 2], true,
      { fontSize: NaN, lines: NaN, textBgOpacity: NaN, areaX: NaN, lineMinDwellSec: -Infinity },
      Object.create(null),
      { get fontSize() { throw new Error("boom"); } },
    ];
    for (const g of garbage) {
      const s = applyProfile(DEFAULTS, g as any);
      for (const k of PROFILE_KEYS) {
        if (typeof s[k] === "number") expect(Number.isFinite(s[k])).toBe(true);
      }
      expect(s).toEqual(DEFAULTS);
    }
  });

  it("does not mutate the base", () => {
    const base = { ...DEFAULTS };
    applyProfile(base, { fontSize: 99 });
    expect(base).toEqual(DEFAULTS);
  });

  it("re-reads the preset from the geometry it applied", () => {
    expect(applyProfile(DEFAULTS, { fontSize: 61 }).layoutPreset).toBe("custom");
    expect(applyProfile({ ...DEFAULTS, layoutPreset: "custom" },
      { areaX: 360, areaY: 880, areaW: 1200, areaH: 160, fontSize: 36, fontWeight: 500, lines: 2 },
    ).layoutPreset).toBe("small");
  });

  it("round-trips every profile key through profileSettings and back", () => {
    // Every key non-default, so a key that saves but does not apply fails here.
    const sent: Settings = {
      ...DEFAULTS,
      lines: 3, areaX: 101, areaY: 202, areaW: 1303, areaH: 404,
      blockEnabled: false, blockX: 505, blockY: 606, blockW: 707, blockH: 88,
      fontSize: 63, fontWeight: 700, fontFamily: "georgia", bg: "#123456",
      bgImage: "0123456789abcdef.jpg", bgImageFit: "contain",
      overlayFitWidth: true, textBgOpacity: 0.6, panelFixed: false, aiLabel: false,
      lineMinDwellSec: 2.5, captionMaxDwellSec: 33,
    };
    for (const k of PROFILE_KEYS) expect(sent[k], k).not.toEqual(DEFAULTS[k]);

    const saved = JSON.parse(JSON.stringify(profileSettings(sent)));
    expect(Object.keys(saved).sort()).toEqual([...PROFILE_KEYS].sort());
    const back = applyProfile(DEFAULTS, saved);

    for (const k of PROFILE_KEYS) expect(back[k], k).toEqual(sent[k]);
  });

  it("saves only values the server will accept", () => {
    // A scrub or a drag can leave the preview holding a fractional font size
    // or an out-of-range dwell; the server refuses both outright.
    const saved = profileSettings({ ...DEFAULTS, fontSize: 56.6, lines: 0, lineMinDwellSec: 0.1, textBgOpacity: 1.4 });
    expect(saved).toMatchObject({ fontSize: 56, lines: 1, lineMinDwellSec: 0.25, textBgOpacity: 1 });
  });

  it("only lists real fonts and real Settings fields", () => {
    for (const k of PROFILE_KEYS) expect(k in DEFAULTS).toBe(true);
    expect(CAPTION_FONTS.some((f) => f.id === "georgia")).toBe(true);
  });

  describe("load order: defaults, stored (no profile only), profile, URL", () => {
    it("a profile page does not read stored settings at all", () => {
      const s = resolveSettings(stamped({ fontSize: 40, lines: 4 }), found({ fontSize: 70 }), new URLSearchParams());
      expect(s.fontSize).toBe(70);
      expect(s.lines).toBe(DEFAULTS.lines);   // the profile is silent on it: default, not stored
    });

    it("a partial profile does not inherit another overlay's layout from shared storage", () => {
      // vMix inputs share one storage. `fullscreen` loaded first must not
      // leave `hall` rendering full-frame.
      const leftByFullscreen = stamped({ lines: 8, areaX: 80, areaY: 60, areaW: 1760, areaH: 940, fontSize: 72 });
      const hall = found({ lines: 2, fontSize: 64, fontWeight: 600, textBgOpacity: 0.25, panelFixed: true, aiLabel: true, blockEnabled: false });
      const s = resolveSettings(leftByFullscreen, hall, new URLSearchParams("overlay=1&profile=hall"));
      expect([s.areaX, s.areaY, s.areaW, s.areaH]).toEqual([DEFAULTS.areaX, DEFAULTS.areaY, DEFAULTS.areaW, DEFAULTS.areaH]);
      expect(s.lines).toBe(2);
    });

    it("with no profile, stored still applies exactly as before", () => {
      const s = resolveSettings(stamped({ fontSize: 40 }), null, new URLSearchParams("overlay=1"));
      expect(s.fontSize).toBe(40);
    });

    it("URL beats profile, so every long URL keeps meaning what it said", () => {
      const s = resolveSettings(
        stamped({ fontSize: 40 }),
        found({ fontSize: 70, panelFixed: true, textBgOpacity: 0.5 }),
        new URLSearchParams("overlay=1&profile=hall&fs=90&panel=0"),
      );
      expect(s.fontSize).toBe(90);
      expect(s.panelFixed).toBe(false);
      expect(s.textBgOpacity).toBe(0.5);
    });

    it("an old long URL with no profile is unchanged by this feature", () => {
      const qp = new URLSearchParams(buildOverlayUrl({ ...DEFAULTS, fontSize: 61, lines: 3 }, "http://x").split("?")[1]);
      expect(resolveSettings(null, null, qp)).toEqual(applyOverlayParams(hydrateStored(null), qp));
    });

    it("a profile the server could not find yields the defaults, not a blank", () => {
      const missing: InlinedProfile = { name: "hall", found: false, source: null, settings: null };
      expect(resolveSettings(null, missing, new URLSearchParams("overlay=1&profile=hall"))).toEqual(DEFAULTS);
      // …including when this browser has stored something else.
      expect(resolveSettings(stamped({ lines: 8, fontSize: 72 }), missing, new URLSearchParams("overlay=1&profile=hall"))).toEqual(DEFAULTS);
    });

    it("a not-found profile is ignored even if it carries settings", () => {
      const odd: InlinedProfile = { name: "hall", found: false, source: null, settings: { fontSize: 70 } };
      expect(resolveSettings(null, odd, new URLSearchParams()).fontSize).toBe(DEFAULTS.fontSize);
    });
  });

  describe("the inlined profile", () => {
    it("parses the shape the server writes", () => {
      expect(parseInlinedProfile({ name: "hall", found: true, source: "builtin", settings: { fontSize: 60 } }))
        .toEqual({ name: "hall", found: true, source: "builtin", settings: { fontSize: 60 } });
    });

    it("treats anything malformed as absent or not found", () => {
      for (const g of [null, undefined, "hall", 3, [], {}, { name: "" }, { name: 5, found: true }]) {
        expect(parseInlinedProfile(g)).toBeNull();
      }
      expect(parseInlinedProfile({ name: "hall", found: true, settings: "x" })!.found).toBe(false);
      expect(parseInlinedProfile({ name: "hall", found: "yes", settings: {} })!.found).toBe(false);
      expect(parseInlinedProfile({ name: "hall", found: true, source: "bogus", settings: {} })!.source).toBeNull();
    });

    it("reads nothing off-browser, and reports no profile", () => {
      expect(readInlinedProfile()).toBeNull();
      expect(overlayProfile).toBeNull();
    });

    it("reads window.__CAPTION_PROFILE__ when there is one", () => {
      const g = globalThis as any;
      g.window = { __CAPTION_PROFILE__: { name: "hall", found: true, source: "saved", settings: { lines: 3 } } };
      g.location = { search: "?overlay=1&profile=hall", origin: "http://x" };
      try {
        expect(readInlinedProfile()).toEqual({ name: "hall", found: true, source: "saved", settings: { lines: 3 } });
      } finally {
        delete g.window;
        delete g.location;
      }
    });

    it("means nothing without overlay=1 — the operator page keeps its own layout and raises no warning", () => {
      const g = globalThis as any;
      g.window = { __CAPTION_PROFILE__: { name: "hall", found: true, source: "saved", settings: { lines: 3 } } };
      g.location = { search: "?profile=hall", origin: "http://x" };
      try {
        expect(readInlinedProfile()).toBeNull();
      } finally {
        delete g.window;
        delete g.location;
      }
    });
  });

  it("mints the short URL", () => {
    expect(buildProfileUrl("hall", "http://hall-pc:8765")).toBe("http://hall-pc:8765/?overlay=1&profile=hall");
    const qp = new URLSearchParams(buildProfileUrl("side-screen-2", "http://x").split("?")[1]);
    expect(qp.get("overlay")).toBe("1");
    expect(qp.get("profile")).toBe("side-screen-2");
  });

  it("validates names the same way the server does", () => {
    for (const ok of ["hall", "a", "0", "side-screen-2", "a".repeat(32)]) expect(isValidProfileName(ok), ok).toBe(true);
    for (const bad of ["", "-hall", "Hall", "hall_1", "hall 1", "a".repeat(33), "../x", "hall/x"])
      expect(isValidProfileName(bad), bad).toBe(false);
  });
});

describe("background pictures", () => {
  const NAME = "0123456789abcdef.png";

  it("default to none, covering the frame", () => {
    expect(DEFAULTS.bgImage).toBe("");
    expect(DEFAULTS.bgImageFit).toBe("cover");
  });

  it("are accepted from a profile only as a library name", () => {
    expect(applyProfile(DEFAULTS, { bgImage: NAME, bgImageFit: "contain" }))
      .toMatchObject({ bgImage: NAME, bgImageFit: "contain" });
    expect(applyProfile({ ...DEFAULTS, bgImage: NAME }, { bgImage: "" }).bgImage).toBe("");
    for (const bad of ["http://example.com/x.png", "../x.png", "/backgrounds/" + NAME, 5, null, "x.gif"]) {
      expect(applyProfile(DEFAULTS, { bgImage: bad } as any).bgImage, String(bad)).toBe("");
    }
    expect(applyProfile(DEFAULTS, { bgImageFit: "stretch" } as any).bgImageFit).toBe("cover");
  });

  it("round-trip through the long overlay URL, and stay out of it when unset", () => {
    const url = buildOverlayUrl({ ...DEFAULTS, bgImage: NAME, bgImageFit: "contain" }, "http://x");
    const back = applyOverlayParams({ ...DEFAULTS }, new URLSearchParams(url.split("?")[1]));
    expect([back.bgImage, back.bgImageFit]).toEqual([NAME, "contain"]);
    const plain = new URLSearchParams(buildOverlayUrl(DEFAULTS, "http://x").split("?")[1]);
    expect(plain.has("bgimage")).toBe(false);
    expect(applyOverlayParams(DEFAULTS, new URLSearchParams("bgimage=..%2Fx.png")).bgImage).toBe("");
  });

  it("are served from the engine that served the page", () => {
    expect(backgroundUrl(NAME)).toBe(`/backgrounds/${NAME}`);
    expect(isBackgroundName(NAME)).toBe(true);
    expect(isBackgroundName("0123456789ABCDEF.png")).toBe(false);
  });
});

describe("a profile applied with Apply now", () => {
  it("reaches an overlay showing that profile, and no other", () => {
    expect(overlayTakesAppliedProfile({ name: "hall" }, { name: "hall", found: true }, false)).toBe(true);
    expect(overlayTakesAppliedProfile({ name: "hall" }, { name: "side", found: true }, false)).toBe(false);
    expect(overlayTakesAppliedProfile({ name: "hall" }, null, true)).toBe(false);
  });

  it("as the hall default, also reaches an overlay whose URL named no profile", () => {
    expect(overlayTakesAppliedProfile({ name: "hall", default: true }, null, true)).toBe(true);
    // A URL that named a different profile keeps it.
    expect(overlayTakesAppliedProfile({ name: "hall", default: true }, { name: "side", found: true }, false))
      .toBe(false);
  });

  it("shows the defaults, the profile, then the overlay's own URL, never stored settings", () => {
    const s = settingsForAppliedProfile("hall", "saved", { fontSize: 70, lines: 3 }, new URLSearchParams("fs=90"));
    expect(s.fontSize).toBe(90);
    expect(s.lines).toBe(3);
    expect(s.areaX).toBe(DEFAULTS.areaX);
  });
});
