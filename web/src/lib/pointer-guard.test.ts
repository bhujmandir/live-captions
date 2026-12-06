import { describe, it, expect } from "vitest";
import { bodyStuck } from "./pointer-guard";

// No DOM in these tests: a document is only asked for <body>'s style and
// whether an open layer exists.
const doc = (pointerEvents: string, openLayer: boolean) =>
  ({ body: { style: { pointerEvents } }, querySelector: () => (openLayer ? {} : null) }) as unknown as Document;

describe("the pointer guard", () => {
  it("calls the page stuck when <body> ignores clicks and nothing is open", () => {
    expect(bodyStuck(doc("none", false))).toBe(true);
  });
  it("leaves an open dialog or menu alone: blocking the page is its job", () => {
    expect(bodyStuck(doc("none", true))).toBe(false);
  });
  it("does nothing while the page takes clicks", () => {
    expect(bodyStuck(doc("", false))).toBe(false);
    expect(bodyStuck(doc("auto", false))).toBe(false);
  });
});
