import { describe, it, expect } from "vitest";
import { singleFlight } from "./api";

describe("a polling request", () => {
  it("is skipped while the last one is still out, so a slow server never collects a queue", async () => {
    let calls = 0;
    let finish!: (v: number) => void;
    const poll = singleFlight(() => { calls += 1; return new Promise<number>((r) => { finish = r; }); });
    const first = poll();
    expect(await poll()).toBeUndefined();
    expect(await poll()).toBeUndefined();
    expect(calls).toBe(1);
    finish(7);
    expect(await first).toBe(7);
    poll();
    expect(calls).toBe(2);
  });

  it("is free again after a failure", async () => {
    let calls = 0;
    const poll = singleFlight(() => { calls += 1; return Promise.reject(new Error("down")); });
    await poll().catch(() => {});
    await poll().catch(() => {});
    expect(calls).toBe(2);
  });
});
