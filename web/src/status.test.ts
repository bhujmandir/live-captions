import { describe, it, expect } from "vitest";
import { summarizeSurfaces, sustainedDisagreement, describeSurfaces } from "./surfaces";
import { serverLinkStatus, speechLinkStatus, capturingStatus, formatElapsed } from "./status";
import { accentShades, resolveTheme } from "./theme";
import { chromeInsets, desktop } from "./desktop";

const open = { conn: "open" as const, downSince: null, now: 0 };

describe("surfaces", () => {
  it("counts fresh surfaces and overlays, and the quiet ones", () => {
    const s = summarizeSurfaces([
      { surface: "overlay-a", on_screen: "hello" },
      { surface: "operator-b", on_screen: "hello" },
      { surface: "overlay-c", stale: true },
    ]);
    expect(s.reporting).toBe(2);
    expect(s.overlays).toBe(1);
    expect(s.stale).toBe(1);
  });
  it("tolerates a missing or malformed list", () => {
    expect(summarizeSurfaces(undefined).reporting).toBe(0);
    expect(summarizeSurfaces([{ surface: "x", error: "boom" }]).reporting).toBe(0);
  });
  it("notices a blank surface only while another shows words", () => {
    expect(summarizeSurfaces([{ surface: "overlay-a", on_screen: "" }, { surface: "overlay-b", on_screen: "" }])
      .blankWhileOthersShow).toEqual([]);
    expect(summarizeSurfaces([{ surface: "overlay-a", on_screen: "" }, { surface: "operator-b", on_screen: "x" }])
      .blankWhileOthersShow).toEqual(["overlay-a"]);
  });
  it("only calls a disagreement sustained across two reads", () => {
    expect(sustainedDisagreement([], ["a"])).toEqual([]);
    expect(sustainedDisagreement(["a"], ["a", "b"])).toEqual(["a"]);
  });
  it("never says on air", () => {
    const sum = summarizeSurfaces([{ surface: "overlay-a", on_screen: "x" }]);
    const d = describeSurfaces(sum, []);
    expect(d.label).toBe("1 overlay reporting");
    expect(`${d.label} ${d.detail}`.toLowerCase()).not.toMatch(/\bon air\b(?!:)/);
    expect(d.detail).toMatch(/not the same as on air/);
  });
  it("warns on a sustained difference or a missing profile", () => {
    const sum = summarizeSurfaces([
      { surface: "overlay-a", on_screen: "x" },
      { surface: "overlay-b", on_screen: "", profile: { name: "hal", found: false } },
    ]);
    expect(describeSurfaces(sum, []).tone).toBe("warn");
    expect(describeSurfaces(sum, ["overlay-b"]).label).toBe("2 overlays, 1 blank");
  });
  it("is idle, not a fault, with nothing reporting", () => {
    expect(describeSurfaces(summarizeSurfaces([]), []).tone).toBe("idle");
  });
  it("words an operator page out of step apart from the overlays, and never as a fault", () => {
    const sum = summarizeSurfaces([
      { surface: "operator-a", on_screen: "" },
      { surface: "operator-b", on_screen: "Shriji Maharaj" },
    ]);
    expect(sum.blankWhileOthersShow).toEqual(["operator-a"]);
    const d = describeSurfaces(sum, ["operator-a"]);
    expect(d.label).toBe("No overlay reporting, 1 page out of step");
    expect(d.label).not.toMatch(/0 overlay/);
    expect(d.tone).toBe("idle");
    expect(d.detail).toMatch(/1 operator page is blank/);
    expect(d.detail).toMatch(/not an output/);

    const withOverlay = describeSurfaces(summarizeSurfaces([
      { surface: "overlay-x", on_screen: "Shriji Maharaj" },
      { surface: "operator-a", on_screen: "" },
    ]), ["operator-a"]);
    expect(withOverlay.label).toBe("1 overlay reporting, 1 page out of step");
    expect(withOverlay.tone).toBe("ok");
  });
  it("does not count operator previews as outputs", () => {
    const d = describeSurfaces(summarizeSurfaces([
      { surface: "operator-a", on_screen: "" },
      { surface: "operator-b", on_screen: "" },
    ]), []);
    expect(d.label).toBe("No overlay reporting");
    expect(d.tone).toBe("idle");
    expect(d.detail).toMatch(/2 operator pages also reporting/);
  });
});

describe("status strip", () => {
  it("server link: ok when open, idle in the grace window, fault once down", () => {
    expect(serverLinkStatus(open).tone).toBe("ok");
    expect(serverLinkStatus({ conn: "closed", downSince: 0, now: 1000 }).tone).toBe("idle");
    expect(serverLinkStatus({ conn: "closed", downSince: 0, now: 5000 }).tone).toBe("fault");
  });
  it("speech link is never a fault while not capturing", () => {
    const s = speechLinkStatus("open", { state: "disconnected", reason: "dropped", attempt: 2 }, false, open);
    expect(s.tone).toBe("idle");
  });
  it("speech link: fault on a drop while capturing, warn on a tidy close", () => {
    expect(speechLinkStatus("open", { state: "disconnected", reason: "dropped", attempt: 2 }, true, open).tone).toBe("fault");
    expect(speechLinkStatus("open", { state: "disconnected", reason: "closed", attempt: 0 }, true, open).tone).toBe("warn");
    expect(speechLinkStatus("open", { state: "connected", reason: null, attempt: 0 }, true, open).tone).toBe("ok");
  });
  it("speech and capture are unknown, not idle-and-fine, without the server", () => {
    expect(speechLinkStatus("closed", { state: "connected", reason: null, attempt: 0 }, true, open).label).toBe("Speech unknown");
    expect(capturingStatus("closed", true, null).label).toBe("Capture unknown");
  });
  it("says capturing, never running or on air", () => {
    const s = capturingStatus("open", true, "4:05");
    expect(s.label).toBe("Capturing 4:05");
    expect(capturingStatus("open", false, null).label).toBe("Not capturing");
  });
  it("formats elapsed time", () => {
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(3_723_000)).toBe("1:02:03");
    expect(formatElapsed(-5)).toBe("0:00");
  });
});

describe("theme and chrome", () => {
  it("follows the OS only when the choice is system", () => {
    expect(resolveTheme("system", true)).toBe("light");
    expect(resolveTheme("system", false)).toBe("dark");
    expect(resolveTheme("dark", true)).toBe("dark");
  });
  it("derives readable accent shades, with dark text on saffron", () => {
    const sh = accentShades("33 100% 50%")!;
    expect(sh.onAccent).toBe("28 60% 9%");
    expect(sh.inkDark).toBe("33 100% 62%");
    expect(sh.inkLight).toBe("33 100% 36%");
    expect(accentShades("220 80% 30%")!.onAccent).toBe("0 0% 100%");
    expect(accentShades("nonsense")).toBe(null);
  });
  it("leaves room for the traffic lights and the Windows controls", () => {
    expect(chromeInsets("darwin")).toEqual({ left: 78, right: 0 });
    expect(chromeInsets("win32")).toEqual({ left: 0, right: 140 });
    expect(chromeInsets(null)).toEqual({ left: 0, right: 0 });
  });
  it("finds no bridge outside the desktop shell", () => {
    expect(desktop()).toBe(null);
  });
});
