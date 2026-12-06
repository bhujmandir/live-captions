import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _resetStoredForTests, readStored, writeStored } from "./env";

const g = globalThis as unknown as { window?: unknown; localStorage?: unknown };

function fakeLocal(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => (m.has(k) ? m.get(k)! : null), setItem: (k: string, v: string) => { m.set(k, v); }, m };
}

describe("stored choices across ports", () => {
  beforeEach(() => _resetStoredForTests());
  afterEach(() => { delete g.window; delete g.localStorage; _resetStoredForTests(); });

  it("is plain localStorage without a shell, as in vMix's browser", () => {
    const ls = fakeLocal({ "captions-device": "BlackHole" });
    g.localStorage = ls;
    expect(readStored("captions-device")).toBe("BlackHole");
    writeStored("captions-theme", "dark");
    expect(ls.m.get("captions-theme")).toBe("dark");
  });

  it("prefers the shell's copy, which a fallback origin's empty localStorage cannot have", () => {
    g.localStorage = fakeLocal();
    g.window = { desktop: { isDesktop: true, uiState: { "captions-device": "Desk input" }, setUiState: () => {} } };
    expect(readStored("captions-device")).toBe("Desk input");
  });

  it("hands a value only this origin has to the shell on first read", () => {
    const sent: [string, string][] = [];
    g.localStorage = fakeLocal({ "captions-settings": "{\"lines\":2}" });
    g.window = { desktop: { isDesktop: true, uiState: {}, setUiState: (k: string, v: string) => sent.push([k, v]) } };
    expect(readStored("captions-settings")).toBe("{\"lines\":2}");
    expect(sent).toEqual([["captions-settings", "{\"lines\":2}"]]);
  });

  it("mirrors every write, and reads its own write back over the start-up snapshot", () => {
    const sent: [string, string][] = [];
    const ls = fakeLocal();
    g.localStorage = ls;
    g.window = { desktop: { isDesktop: true, uiState: { "captions-theme": "light" }, setUiState: (k: string, v: string) => sent.push([k, v]) } };
    writeStored("captions-theme", "dark");
    expect(sent).toEqual([["captions-theme", "dark"]]);
    expect(ls.m.get("captions-theme")).toBe("dark");
    expect(readStored("captions-theme")).toBe("dark");
  });

  it("survives a shell that throws, an older shell without the store, and no storage at all", () => {
    g.localStorage = fakeLocal();
    g.window = { desktop: { isDesktop: true, uiState: null, setUiState: () => { throw new Error("x"); } } };
    expect(() => writeStored("k", "v")).not.toThrow();
    g.window = { desktop: { isDesktop: true } };
    expect(readStored("k")).toBe("v");
    delete g.localStorage;
    delete g.window;
    expect(readStored("k")).toBeNull();
    expect(() => writeStored("k", "v")).not.toThrow();
  });
});
