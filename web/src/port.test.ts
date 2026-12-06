import { describe, expect, it } from "vitest";
import {
  bannerShowing, portQuietLine, programLabel,
  formatSince, holderDetails, normalizePortStatus, offOverlayPort, parsePort, portBanner, portStatus, portWarning, OVERLAY_PORT,
} from "./port";

describe("off the overlay URL's port", () => {
  it("is quiet on 8765 and when the port is unknown", () => {
    expect(OVERLAY_PORT).toBe(8765);
    for (const p of [8765, null, undefined, 0, NaN, 8766.5]) {
      expect(offOverlayPort(p as number)).toBeNull();
      expect(portStatus(p as number)).toBeNull();
    }
  });

  it("names any other port, in the warning and the strip", () => {
    expect(offOverlayPort(8766)).toBe(8766);
    expect(portWarning(8766)).toBe(
      "Running on port 8766. The overlay URL saved in your video mixer still uses 8765 unless you changed it: "
      + "paste this URL into its browser input, or switch back to 8765.",
    );
    expect(portWarning(8766, false)).toContain("paste the overlay URL from Live into its browser input");
    const s = portStatus(8796)!;
    expect(s.label).toBe("Port 8796");
    expect(s.tone).toBe("warn");
    expect(s.detail).toContain("8765");
  });
});

describe("parsePort", () => {
  it("takes whole numbers from 1024 to 65535", () => {
    expect(parsePort("8765")).toEqual({ ok: true, port: 8765 });
    expect(parsePort(" 1024 ")).toEqual({ ok: true, port: 1024 });
    expect(parsePort("65535")).toEqual({ ok: true, port: 65535 });
  });
  it("refuses the rest with one sentence", () => {
    for (const t of ["", "80", "1023", "65536", "8765.5", "-8765", "87a5", "1e4"]) {
      const r = parsePort(t);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe("A whole number from 1024 to 65535.");
    }
  });
});


const busy = (over: Record<string, unknown> = {}) => normalizePortStatus({
  preferred: 8765, actual: 8766, preferredBusy: true,
  holder: { pid: 4312, name: "python.exe", process: "python", commandLine: "python live_captions.py --port 8765", startedAt: "2026-12-06T07:42:00", ownedByUser: true },
  canStop: true, ...over,
})!;

describe("normalizePortStatus", () => {
  it("reads the shell's status and refuses what it cannot read", () => {
    expect(busy().holder?.pid).toBe(4312);
    expect(normalizePortStatus(null)).toBeNull();
    expect(normalizePortStatus({ preferred: "8765", actual: 8766 })).toBeNull();
    expect(normalizePortStatus({ preferred: 8765, actual: 70000 })).toBeNull();
  });
  it("drops a holder without a pid and name, and canStop with it", () => {
    const s = normalizePortStatus({ preferred: 8765, actual: 8766, preferredBusy: true, holder: { name: "x" }, canStop: true })!;
    expect(s.holder).toBeNull();
    expect(s.canStop).toBe(false);
  });
});

describe("portBanner", () => {
  it("says the shell fell back, in the words asked for", () => {
    const b = portBanner(busy(), 8766, { reclaim: true })!;
    expect(b.message).toBe("Port 8765 was busy, so Live Captions is running on 8766. The overlay URL saved in your video mixer uses 8765 until you update it.");
    expect(b.actual).toBe(8766);
    expect(b.details).toBe(true);
  });
  it("disables Move back while the port is held, and says by whom", () => {
    expect(portBanner(busy(), 8766, { reclaim: true })!.move).toEqual({ disabled: true, reason: "python.exe is still using 8765." });
    expect(portBanner(busy({ legacy: true }), 8766, { reclaim: true })!.move!.reason).toBe("An older Live Captions is still using 8765.");
    expect(portBanner(busy({ holder: null }), 8766, { reclaim: true })!.move!.reason).toBe("8765 is still in use.");
    expect(portBanner(busy({ preferredBusy: false }), 8766, { reclaim: true })!.move).toEqual({ disabled: false, reason: null });
  });
  it("offers no Move back from a shell without the call", () => {
    expect(portBanner(busy(), 8766, { reclaim: false })!.move).toBeNull();
  });
  it("is hidden when the engine is on the preferred port, whatever that is", () => {
    expect(portBanner(busy({ actual: 8765 }), 8765, { reclaim: true })).toBeNull();
    expect(portBanner(busy({ preferred: 8770, actual: 8770 }), 8770, { reclaim: true })).toBeNull();
  });
  it("in a plain browser, shows only off 8765, with Copy alone and no claimed cause", () => {
    expect(portBanner(null, 8765, { reclaim: false })).toBeNull();
    expect(portBanner(null, null, { reclaim: false })).toBeNull();
    const b = portBanner(null, 8796, { reclaim: true })!;
    expect(b.message).toBe("Live Captions is running on port 8796, not 8765. The overlay URL saved in your video mixer uses 8765 until you update it.");
    expect(b.move).toBeNull();
    expect(b.details).toBe(false);
  });
});

describe("holderDetails", () => {
  const now = new Date("2026-12-06T10:45:00").getTime();
  it("names the process, its PID, command line and age", () => {
    const d = holderDetails(busy(), now);
    expect(d.title).toBe("python.exe is using 8765");
    expect(d.rows).toEqual([
      { label: "Program", value: "python.exe" },
      { label: "Process ID", value: "4312" },
      { label: "Command line", value: "python live_captions.py --port 8765", mono: true },
      { label: "Running", value: "Since 07:42, 3 h ago" },
    ]);
    expect(d.canStop).toBe(true);
  });
  it("phrases an older Live Captions as itself", () => {
    const d = holderDetails(busy({ legacy: true }), now);
    expect(d.title).toBe("An older Live Captions is using 8765");
    expect(d.body).toContain("setup this app replaces");
  });
  it("says why it cannot stop another user's process", () => {
    const d = holderDetails(busy({ canStop: false, holder: { pid: 9, name: "svchost.exe", ownedByUser: false } }), now);
    expect(d.canStop).toBe(false);
    expect(d.stopNote).toBe("It belongs to another user on this computer, so this app cannot stop it.");
  });
  it("falls back to the shell's reason when the holder is unknown, and says when the port frees up", () => {
    expect(holderDetails(busy({ holder: null, reason: "access denied reading the process table" }), now).body)
      .toBe("access denied reading the process table.");
    expect(holderDetails(busy({ holder: null }), now).title).toBe("Something else is using 8765");
    expect(holderDetails(busy({ preferredBusy: false }), now).title).toBe("8765 is free now");
  });
});

describe("formatSince", () => {
  const now = new Date("2026-12-06T10:45:00").getTime();
  it("gives the clock, and the date when not today", () => {
    expect(formatSince("2026-12-06T10:44:40", now)).toBe("Since 10:44, just now");
    expect(formatSince("2026-12-06T10:15:00", now)).toBe("Since 10:15, 30 min ago");
    expect(formatSince("2026-12-04T07:42:00", now)).toBe("Since 4 Dec 07:42, 2 days ago");
    expect(formatSince("not a time", now)).toBeNull();
  });
});

describe("saying it once", () => {
  it("names the process only when the name does not already say it", () => {
    expect(programLabel({ name: "Python (http.server)", process: "Python" })).toBe("Python (http.server)");
    expect(programLabel({ name: "python.exe", process: "python" })).toBe("python.exe");
    expect(programLabel({ name: "Live Captions Helper", process: "node" })).toBe("Live Captions Helper (node)");
    expect(programLabel({ name: "svchost.exe" })).toBe("svchost.exe");
  });

  it("quiets the card and Preferences only while the banner is up", () => {
    const fallback = normalizePortStatus({ preferred: 8765, actual: 8766, preferredBusy: true, holder: null })!;
    expect(bannerShowing(fallback, 8766)).toBe(true);
    // A deliberate non-8765 preference, running where asked: no banner, so the full warning stays.
    const chosen = normalizePortStatus({ preferred: 8770, actual: 8770, preferredBusy: false, holder: null })!;
    expect(bannerShowing(chosen, 8770)).toBe(false);
    // A plain browser off 8765 has the banner too.
    expect(bannerShowing(null, 8796)).toBe(true);
    expect(bannerShowing(null, 8765)).toBe(false);
    expect(portQuietLine(8766)).toBe("On port 8766, see the banner above.");
  });
});
