import { describe, it, expect } from "vitest";
import { viewFromSearch } from "./route";

describe("viewFromSearch", () => {
  it("opens Preferences for the tray's URL", () => {
    expect(viewFromSearch("?view=settings")).toEqual({ tab: "preferences", section: null });
    expect(viewFromSearch("?view=settings&section=startup")).toEqual({ tab: "preferences", section: "startup" });
  });
  it("knows the other screens and ignores anything else", () => {
    expect(viewFromSearch("?view=outputs").tab).toBe("outputs");
    expect(viewFromSearch("?view=nope").tab).toBeNull();
    expect(viewFromSearch("").tab).toBeNull();
  });
  it("only takes a section for Preferences, and only a plain one", () => {
    expect(viewFromSearch("?view=live&section=startup").section).toBeNull();
    expect(viewFromSearch("?view=settings&section=%3Cscript%3E").section).toBeNull();
  });
});
