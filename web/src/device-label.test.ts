import { describe, it, expect } from "vitest";
import { baseName, deviceLabel } from "./device-label";
import type { AudioDevice } from "./types";

const dev = (p: Partial<AudioDevice> & { id: number; name: string }): AudioDevice =>
  ({ channels: 1, default: false, ...p });

describe("device labels", () => {
  it("takes the host API off the server's name", () => {
    expect(baseName(dev({ id: 1, name: "MacBook Pro Microphone — Core Audio", hostApi: "Core Audio" }))).toBe("MacBook Pro Microphone");
    expect(baseName(dev({ id: 1, name: "X — MME", deviceName: "X", hostApi: "MME" }))).toBe("X");
  });
  it("names the option by the device, and says the host API and default beside it", () => {
    const mac = dev({ id: 6, name: "MacBook Pro Microphone — Core Audio", hostApi: "Core Audio", default: true });
    const l = deviceLabel(mac, [mac]);
    expect(l.option).toBe("MacBook Pro Microphone");
    expect(l.note).toBe("Core Audio, the system default input");
    expect(l.full).toBe("MacBook Pro Microphone (Core Audio), system default");
  });
  it("keeps the host API in the option where names collide", () => {
    const a = dev({ id: 1, name: "Desk feed — MME", hostApi: "MME" });
    const b = dev({ id: 2, name: "Desk feed — Windows WASAPI", hostApi: "Windows WASAPI", worksAt16k: false });
    expect(deviceLabel(a, [a, b]).option).toBe("Desk feed (MME)");
    expect(deviceLabel(b, [a, b]).option).toBe("Desk feed (Windows WASAPI), unavailable at 16 kHz");
  });
});
