// The port fallback's words and decisions (portstatus.ts), the native
// confirmations' wording and test hook (dialogs.ts), and which copy of the app
// gets the real prefs folder (install.ts). Pure functions; any OS.

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  AUTO_MOVE_COOLDOWN_MS,
  buildPortStatus,
  fallbackNotice,
  holderPhrase,
  movedBackNotice,
  reclaimRefusal,
  samePortStatus,
  shouldAutoMoveBack,
  trayPortLine,
} from "../src/main/portstatus";
import {
  moveBackWhileCapturing,
  quitWhileCapturing,
  stopCaptions,
  testConfirmAnswer,
} from "../src/main/dialogs";
import { isInstalledCopy, userDataDir, USER_DATA_NAME, OTHER_COPY_USER_DATA_NAME } from "../src/main/install";
import type { Holder } from "../src/main/portholder";

const httpServer: Holder = {
  pid: 44363,
  name: "Python (http.server)",
  process: "Python",
  commandLine: "/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python -m http.server 8765 --bind 127.0.0.1",
  startedAt: "2026-11-04T08:43:56.000Z",
  ownedByUser: true,
};

// ── PortStatus ───────────────────────────────────────────────────────────────

test("status: fallback with an identified holder of this user's can be stopped", () => {
  const s = buildPortStatus({
    preferred: 8765, actual: 8766, preferredBusy: true, holder: httpServer, legacy: false, selfPids: [1, 2],
  });
  assert.deepEqual(s, {
    preferred: 8765,
    actual: 8766,
    preferredBusy: true,
    holder: {
      pid: 44363,
      name: "Python (http.server)",
      process: "Python",
      commandLine: httpServer.commandLine,
      startedAt: "2026-11-04T08:43:56.000Z",
      ownedByUser: true,
    },
    canStop: true,
  });
});

test("status: another user's holder, or an unknown owner, cannot be stopped", () => {
  const other = buildPortStatus({
    preferred: 8765, actual: 8766, preferredBusy: true, holder: { ...httpServer, ownedByUser: false }, legacy: false, selfPids: [],
  });
  assert.equal(other.canStop, undefined);
  assert.equal(other.holder?.ownedByUser, false);
  const unknown = buildPortStatus({
    preferred: 8765, actual: 8766, preferredBusy: true, holder: { ...httpServer, ownedByUser: null }, legacy: false, selfPids: [],
  });
  assert.equal(unknown.canStop, undefined);
  assert.equal("ownedByUser" in unknown.holder!, false, "null owner is left out, not sent as null");
});

test("status: this app's own PIDs are never offered for stopping", () => {
  const s = buildPortStatus({
    preferred: 8765, actual: 8766, preferredBusy: true, holder: httpServer, legacy: false, selfPids: [44363],
  });
  assert.equal(s.canStop, undefined);
});

test("status: busy but unidentified carries the reason; free carries no holder", () => {
  const busy = buildPortStatus({
    preferred: 8765, actual: 8766, preferredBusy: true, holder: null, legacy: false,
    unknownReason: "Couldn't tell which program it is.", selfPids: [],
  });
  assert.equal(busy.holder, null);
  assert.equal(busy.reason, "Couldn't tell which program it is.");
  const free = buildPortStatus({
    preferred: 8765, actual: 8766, preferredBusy: false, holder: httpServer, legacy: true, selfPids: [],
  });
  assert.deepEqual(free, { preferred: 8765, actual: 8766, preferredBusy: false, holder: null });
});

test("status: an older Live Captions is flagged legacy", () => {
  const s = buildPortStatus({
    preferred: 8765, actual: 8766, preferredBusy: true,
    holder: { ...httpServer, name: "Live Captions (from source)" }, legacy: true, selfPids: [],
  });
  assert.equal(s.legacy, true);
  assert.equal(holderPhrase(s), "an older Live Captions");
});

test("samePortStatus compares by value", () => {
  const a = buildPortStatus({ preferred: 8765, actual: 8766, preferredBusy: true, holder: httpServer, legacy: false, selfPids: [] });
  const b = buildPortStatus({ preferred: 8765, actual: 8766, preferredBusy: true, holder: { ...httpServer }, legacy: false, selfPids: [] });
  assert.equal(samePortStatus(a, b), true);
  assert.equal(samePortStatus(a, { ...b, preferredBusy: false }), false);
  assert.equal(samePortStatus(null, a), false);
});

// ── Words ────────────────────────────────────────────────────────────────────

test("the fallback notification says what happened and both ways out", () => {
  assert.deepEqual(fallbackNotice(8765, 8766), {
    title: "Live Captions is on port 8766",
    body: "Port 8765 was busy, so Live Captions is running on 8766. Update the overlay URL in your video mixer or move back to 8765.",
  });
  assert.match(movedBackNotice(8765, 8766).body, /moved back from 8766/);
  assert.equal(trayPortLine(8765, 8766), "Running on port 8766 (not 8765)");
});

test("reclaimRefusal names who still holds the port, or nothing when it may go", () => {
  const base = { preferred: 8765, actual: 8766, legacy: false, selfPids: [] };
  assert.equal(
    reclaimRefusal(buildPortStatus({ ...base, preferredBusy: true, holder: httpServer })),
    "Python (http.server) (PID 44363) is still using port 8765.",
  );
  assert.equal(
    reclaimRefusal(buildPortStatus({ ...base, preferredBusy: true, holder: httpServer, legacy: true })),
    "An older Live Captions is still using port 8765.",
  );
  assert.equal(reclaimRefusal(buildPortStatus({ ...base, preferredBusy: true, holder: null })), "Port 8765 is still in use.");
  assert.equal(reclaimRefusal(buildPortStatus({ ...base, preferredBusy: false, holder: null })), null);
});

// ── Moving back by itself ────────────────────────────────────────────────────

test("auto move back: only when free, captions known off, and not just after the last", () => {
  const ok = { actual: 8766, preferred: 8765, preferredFree: true, capturing: false as boolean | null, lastAutoMoveAt: 0, now: 1e12 };
  assert.equal(shouldAutoMoveBack(ok), true);
  assert.equal(shouldAutoMoveBack({ ...ok, capturing: true }), false, "never while capturing");
  assert.equal(shouldAutoMoveBack({ ...ok, capturing: null }), false, "never when it cannot tell");
  assert.equal(shouldAutoMoveBack({ ...ok, preferredFree: false }), false);
  assert.equal(shouldAutoMoveBack({ ...ok, actual: 8765 }), false, "already there");
  assert.equal(shouldAutoMoveBack({ ...ok, lastAutoMoveAt: ok.now - AUTO_MOVE_COOLDOWN_MS + 1 }), false, "cooldown");
  assert.equal(shouldAutoMoveBack({ ...ok, lastAutoMoveAt: ok.now - AUTO_MOVE_COOLDOWN_MS }), true);
});

// ── Native confirmations ─────────────────────────────────────────────────────

test("quit confirmation: says captions stop, defaults to keeping them", () => {
  const on = quitWhileCapturing(true);
  assert.equal(on.message, "Captions are on. Quitting stops them in the hall.");
  assert.equal(on.buttons[on.acceptIndex], "Quit and stop captions");
  assert.equal(on.buttons[on.cancelIndex], "Keep captions running");
  assert.match(quitWhileCapturing(null).message, /cannot tell whether captions are on/);
});

test("stop-captions and move-back confirmations name the consequence", () => {
  const st = stopCaptions();
  assert.equal(st.buttons[st.acceptIndex], "Stop captions");
  const mv = moveBackWhileCapturing(8765, 8766, true);
  assert.equal(mv.title, "Move back to port 8765?");
  assert.equal(mv.message, "Captions are on. Moving from port 8766 to 8765 restarts the engine and stops them.");
  assert.equal(mv.buttons[mv.acceptIndex], "Restart on 8765");
  assert.equal(mv.buttons[mv.cancelIndex], "Cancel");
  assert.match(moveBackWhileCapturing(8765, 8766, null).message, /cannot tell/);
});

test("test hook: honoured only with LIVE_CAPTIONS_USER_DATA", () => {
  assert.equal(testConfirmAnswer({ LIVE_CAPTIONS_TEST_CONFIRM: "accept" }), null, "an installed app never skips a dialog");
  assert.equal(testConfirmAnswer({ LIVE_CAPTIONS_USER_DATA: "/tmp/x", LIVE_CAPTIONS_TEST_CONFIRM: "accept" }), "accept");
  assert.equal(testConfirmAnswer({ LIVE_CAPTIONS_USER_DATA: "/tmp/x", LIVE_CAPTIONS_TEST_CONFIRM: "Reject" }), "reject");
  assert.equal(testConfirmAnswer({ LIVE_CAPTIONS_USER_DATA: "/tmp/x", LIVE_CAPTIONS_TEST_CONFIRM: "yes" }), null);
  assert.equal(testConfirmAnswer({ LIVE_CAPTIONS_USER_DATA: "/tmp/x" }), null);
});

// ── Which copy gets the real prefs folder ────────────────────────────────────

test("installed copies: macOS /Applications and ~/Applications only", () => {
  const exe = "/Contents/MacOS/Live Captions";
  assert.equal(isInstalledCopy(`/Applications/Live Captions.app${exe}`, "darwin", {}, "/Users/u"), true);
  assert.equal(isInstalledCopy(`/Users/u/Applications/Live Captions.app${exe}`, "darwin", {}, "/Users/u"), true);
  assert.equal(
    isInstalledCopy(`/Users/u/code/live-captions/desktop/release/mac-arm64/Live Captions.app${exe}`, "darwin", {}, "/Users/u"),
    false,
  );
  assert.equal(isInstalledCopy(`/Users/u/Downloads/Live Captions.app${exe}`, "darwin", {}, "/Users/u"), false);
  assert.equal(isInstalledCopy(`/ApplicationsOld/Live Captions.app${exe}`, "darwin", {}, "/Users/u"), false);
});

test("installed copies: Windows per-user and per-machine, case-insensitive", () => {
  const env = {
    LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
  };
  assert.equal(isInstalledCopy("C:\\Users\\u\\AppData\\Local\\Programs\\Live Captions\\Live Captions.exe", "win32", env, "C:\\Users\\u"), true);
  assert.equal(isInstalledCopy("c:\\program files\\Live Captions\\Live Captions.exe", "win32", env, "C:\\Users\\u"), true);
  assert.equal(isInstalledCopy("D:\\builds\\win-unpacked\\Live Captions.exe", "win32", env, "C:\\Users\\u"), false);
  assert.equal(isInstalledCopy("C:\\Users\\u\\Downloads\\Live Captions.exe", "win32", env, "C:\\Users\\u"), false);
});

test("installed copies: Linux AppImage, /opt, /usr", () => {
  assert.equal(isInstalledCopy("/tmp/.mount_LiveCa/live-captions", "linux", { APPIMAGE: "/home/u/Live.AppImage" }, "/home/u"), true);
  assert.equal(isInstalledCopy("/opt/Live Captions/live-captions", "linux", {}, "/home/u"), true);
  assert.equal(isInstalledCopy("/home/u/src/desktop/release/linux-unpacked/live-captions", "linux", {}, "/home/u"), false);
});

test("userData: the real folder only for the installed, packaged app", () => {
  // path.join, as the code does: on the Windows runner the separator is "\\".
  const appData = "/Users/u/Library/Application Support";
  assert.equal(userDataDir({ appData, packaged: true, installed: true }), path.join(appData, USER_DATA_NAME));
  assert.equal(userDataDir({ appData, packaged: true, installed: false }), path.join(appData, OTHER_COPY_USER_DATA_NAME));
  assert.equal(userDataDir({ appData, packaged: false, installed: false }), path.join(appData, OTHER_COPY_USER_DATA_NAME));
  assert.equal(userDataDir({ appData, packaged: true, installed: true, override: "/scratch/ud" }), "/scratch/ud");
});
