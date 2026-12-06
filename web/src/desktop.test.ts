import { afterEach, describe, expect, it } from "vitest";
import { syncTitleBarTheme } from "./desktop";

const g = globalThis as unknown as { window?: unknown };
const bridge = (extra: object) => ({ window: { desktop: { isDesktop: true, platform: "win32", ...extra } } });

describe("syncTitleBarTheme", () => {
  afterEach(() => { delete g.window; });

  it("passes the choice through, system included, when the shell has the method", () => {
    const seen: string[] = [];
    g.window = bridge({ setTitleBarTheme: (t: string) => { seen.push(t); } }).window;
    syncTitleBarTheme("light");
    syncTitleBarTheme("system");
    expect(seen).toEqual(["light", "system"]);
  });

  it("does nothing in a browser or an older shell", () => {
    expect(() => syncTitleBarTheme("dark")).not.toThrow();
    g.window = bridge({}).window;
    expect(() => syncTitleBarTheme("dark")).not.toThrow();
  });

  it("swallows a throwing or rejecting shell call", async () => {
    g.window = bridge({ setTitleBarTheme: () => { throw new Error("x"); } }).window;
    expect(() => syncTitleBarTheme("dark")).not.toThrow();
    g.window = bridge({ setTitleBarTheme: () => Promise.reject(new Error("y")) }).window;
    expect(() => syncTitleBarTheme("dark")).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});
