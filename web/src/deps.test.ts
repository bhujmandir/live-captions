import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Radix's layer primitives keep module-level state: the stack of open layers
// and <body>'s pointer-events before the first one opened. Two copies of one
// in the bundle keep two stacks, and a dialog opened from a menu then left
// the whole operator page unclickable (the profile switcher, December 2026).
// So each must resolve to exactly one version. If this fails after an
// upgrade, bring every @radix-ui package up together: `pnpm up "@radix-ui/*" --latest`.
// Only the ones holding page-wide state are listed: a second copy of a
// stateless one (context, primitive) costs bytes, not behaviour.
const SHARED = [
  "@radix-ui/react-dismissable-layer", // the layer stack, <body> pointer-events
  "@radix-ui/react-focus-scope",       // the stack of trapped focus scopes
  "@radix-ui/react-focus-guards",      // a page-wide count of focus guards
  "react-remove-scroll",               // the scroll-lock stack dialogs share
];

describe("the Radix primitives in the lockfile", () => {
  const lock = readFileSync(fileURLToPath(new URL("../pnpm-lock.yaml", import.meta.url)), "utf8");
  for (const name of SHARED) {
    it(`resolve ${name} to one version`, () => {
      const re = new RegExp(`^  '?${name}@([0-9][^'(:]*)'?:`, "gm");
      const versions = new Set([...lock.matchAll(re)].map((m) => m[1]));
      expect([...versions].length, [...versions].join(", ")).toBeLessThanOrEqual(1);
    });
  }
});
