// The UI-state store (uistate.ts): what survives a port change. Real files in
// a temp folder; any OS.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UiStateStore, writeAtomic } from "../src/main/uistate";

function tmpFile(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-state-test-"));
  return { dir, file: path.join(dir, "sub", "ui-state.json") };
}

test("no file yet: empty, and the first write creates it (and its folder)", (t) => {
  const { dir, file } = tmpFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = new UiStateStore(file);
  assert.deepEqual(s.snapshot(), {});
  assert.deepEqual(s.set("captions-device", "3"), { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { "captions-device": "3" });
});

test("values survive a new store (a new shell) and null deletes", (t) => {
  const { dir, file } = tmpFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = new UiStateStore(file);
  a.set("captions-theme", "light");
  a.set("captions-settings", JSON.stringify({ srcLang: "gu-IN", tgtLang: "en-IN" }));
  const b = new UiStateStore(file);
  assert.deepEqual(b.snapshot(), {
    "captions-theme": "light",
    "captions-settings": '{"srcLang":"gu-IN","tgtLang":"en-IN"}',
  });
  assert.deepEqual(b.set("captions-theme", null), { ok: true });
  assert.deepEqual(new UiStateStore(file).snapshot(), { "captions-settings": '{"srcLang":"gu-IN","tgtLang":"en-IN"}' });
  assert.deepEqual(b.set("never-set", null), { ok: true }, "deleting a missing key is fine");
});

test("snapshot is a copy: changing it changes nothing stored", (t) => {
  const { dir, file } = tmpFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = new UiStateStore(file);
  s.set("k", "v");
  const snap = s.snapshot();
  snap.k = "changed";
  assert.equal(s.snapshot().k, "v");
});

test("refused: bad keys, non-string values, and anything over the size cap (nothing written)", (t) => {
  const { dir, file } = tmpFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = new UiStateStore(file, 1000);
  assert.equal(s.set("", "v").ok, false);
  assert.equal(s.set("x".repeat(201), "v").ok, false);
  assert.equal(s.set(42, "v").ok, false);
  assert.equal(s.set("k", 42).ok, false);
  assert.equal(s.set("k", { a: 1 }).ok, false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(s.set("small", "a".repeat(100)).ok, true);
  const big = s.set("big", "b".repeat(1000));
  assert.equal(big.ok, false);
  assert.match(big.reason!, /over the 1000 byte limit/);
  assert.deepEqual(Object.keys(new UiStateStore(file).snapshot()), ["small"], "the refused write left the file as it was");
});

test("the cap counts UTF-8 bytes, not characters", (t) => {
  const { dir, file } = tmpFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = new UiStateStore(file, 100);
  // 40 Gujarati characters are 120 bytes in UTF-8.
  assert.equal(s.set("k", "ગ".repeat(40)).ok, false);
  assert.equal(s.set("k", "ગ".repeat(20)).ok, true);
});

test("a damaged file is set aside as .bad and the store starts empty", (t) => {
  const { dir, file } = tmpFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"captions-device": "3"', "utf8");
  const warnings: string[] = [];
  const s = new UiStateStore(file, undefined, (m) => warnings.push(m));
  assert.deepEqual(s.snapshot(), {});
  assert.equal(warnings.length, 1);
  assert.equal(fs.readFileSync(file + ".bad", "utf8"), '{"captions-device": "3"');
  assert.equal(s.set("captions-device", "4").ok, true);
});

test("non-string values in the file are dropped, strings kept", (t) => {
  const { dir, file } = tmpFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ a: "1", b: 2, c: null, d: { e: 1 } }), "utf8");
  assert.deepEqual(new UiStateStore(file).snapshot(), { a: "1" });
});

test("writeAtomic replaces the file whole and leaves no temp file", (t) => {
  const { dir, file } = tmpFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeAtomic(file, "one");
  writeAtomic(file, "two");
  assert.equal(fs.readFileSync(file, "utf8"), "two");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["ui-state.json"]);
});
