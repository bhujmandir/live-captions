import { describe, it, expect } from "vitest";
import { engineOrigin } from "./engine-origin";

const loc = (href: string) => {
  const u = new URL(href);
  return { protocol: u.protocol, hostname: u.hostname, port: u.port, origin: u.origin };
};

describe("engineOrigin", () => {
  it("uses the engine's port when the page is the dev server", () => {
    expect(engineOrigin(loc("http://localhost:5199/"), 8792)).toBe("http://localhost:8792");
  });
  it("keeps this page's origin when it is the engine", () => {
    expect(engineOrigin(loc("http://127.0.0.1:8765/"), 8765)).toBe("http://127.0.0.1:8765");
    expect(engineOrigin(loc("http://captions.local/"), 80)).toBe("http://captions.local");
  });
  it("keeps this page's origin when the port is unknown", () => {
    expect(engineOrigin(loc("http://localhost:5199/"), null)).toBe("http://localhost:5199");
  });
  it("keeps a LAN host, so a URL copied on another machine still names the hall PC", () => {
    expect(engineOrigin(loc("http://192.168.1.20:5173/"), 8765)).toBe("http://192.168.1.20:8765");
  });
});
