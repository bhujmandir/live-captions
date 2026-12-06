import { describe, it, expect } from "vitest";
import type { SettingDef } from "./app-api";
import {
  stepsFor, stepGate, nextStep, prevStep, progress, keyNeeds, serviceChoice, canCapture,
  secretWillBeSet, listeningKey,
} from "./onboarding";

function def(p: Partial<SettingDef> & { key: string }): SettingDef {
  return {
    group: "services", label: p.key, help: "", type: "string", value: null, default: null,
    source: "default", advanced: false, applies: "restart", ...p,
  };
}

const speech = (v: string) => def({
  key: "CAPTION_SPEECH", type: "enum", value: v, default: "sarvam",
  choices: [{ value: "sarvam", label: "Sarvam" }, { value: "gemini", label: "Gemini Live" }],
});
const translator = (v: string) => def({ key: "CAPTION_TRANSLATOR", type: "enum", value: v, default: "gemini" });
const sarvamKey = (set: boolean) => def({ key: "SARVAM_API_KEY", type: "secret", is_set: set, label: "Sarvam API key" });
const geminiKey = (set: boolean) => def({ key: "GEMINI_API_KEY", type: "secret", is_set: set, label: "Gemini API key" });

describe("steps", () => {
  it("include Startup only on the desktop", () => {
    expect(stepsFor({ desktop: true })).toContain("startup");
    expect(stepsFor({ desktop: false })).not.toContain("startup");
  });
  it("run Welcome first and Ready last", () => {
    const s = stepsFor({ desktop: false });
    expect(s[0]).toBe("welcome");
    expect(s[s.length - 1]).toBe("done");
  });
  it("step forward and back, stopping at the ends", () => {
    const s = stepsFor({ desktop: false });
    expect(nextStep(s, "welcome")).toBe("import");
    expect(prevStep(s, "welcome")).toBe(null);
    expect(nextStep(s, "done")).toBe(null);
    expect(nextStep(s, "overlay")).toBe("done");
  });
  it("report progress from 0 at Welcome to 1 at Ready", () => {
    const s = stepsFor({ desktop: true });
    expect(progress(s, "welcome")).toBe(0);
    expect(progress(s, "done")).toBe(1);
    expect(progress(s, "audio")).toBeGreaterThan(0);
  });
});

describe("which key blocks a capture", () => {
  it("is Sarvam's when Sarvam listens", () => {
    expect(listeningKey(serviceChoice([speech("sarvam")], {}))).toBe("SARVAM_API_KEY");
  });
  it("is Gemini's when Gemini Live listens, including when staged before Save", () => {
    expect(listeningKey(serviceChoice([speech("sarvam")], { CAPTION_SPEECH: "gemini" }))).toBe("GEMINI_API_KEY");
  });
  it("a missing translator key is a warning, never a gate", () => {
    const needs = keyNeeds({ speech: "sarvam", translator: "gemini" });
    expect(needs.find((n) => n.key === "SARVAM_API_KEY")?.required).toBe(true);
    expect(needs.find((n) => n.key === "GEMINI_API_KEY")?.required).toBe(false);
  });
  it("Gemini-only still offers the Mayura rung, optionally", () => {
    const needs = keyNeeds({ speech: "gemini", translator: "gemini" });
    expect(needs.map((n) => [n.key, n.required])).toEqual([["GEMINI_API_KEY", true], ["SARVAM_API_KEY", false]]);
  });
});

describe("the Speech step", () => {
  it("blocks, and cannot be skipped, while the listening key is missing", () => {
    const all = [speech("sarvam"), translator("gemini"), sarvamKey(false), geminiKey(true)];
    const g = stepGate("speech", all, {});
    expect(g.canContinue).toBe(false);
    expect(g.canSkip).toBe(false);
    expect(g.reason).toMatch(/Sarvam API key/);
  });
  it("lets through once a key is typed, before it is saved", () => {
    const all = [speech("sarvam"), sarvamKey(false)];
    expect(stepGate("speech", all, { SARVAM_API_KEY: "sk-1" }).canContinue).toBe(true);
    expect(canCapture(all, { SARVAM_API_KEY: "sk-1" })).toBe(true);
  });
  it("treats a key set by the environment or stored earlier as set", () => {
    expect(stepGate("speech", [speech("sarvam"), sarvamKey(true)], {}).canContinue).toBe(true);
  });
  it("re-gates when the listening service changes to one with no key", () => {
    const all = [speech("sarvam"), sarvamKey(true), geminiKey(false)];
    expect(stepGate("speech", all, { CAPTION_SPEECH: "gemini" }).canContinue).toBe(false);
  });
  it("does not count a whitespace key, or a cleared one", () => {
    const all = [speech("sarvam"), sarvamKey(true)];
    expect(secretWillBeSet(all, { SARVAM_API_KEY: "   " }, "SARVAM_API_KEY")).toBe(false);
    expect(secretWillBeSet(all, { SARVAM_API_KEY: null }, "SARVAM_API_KEY")).toBe(false);
  });
  it("lets the operator through when the server described no keys at all", () => {
    const g = stepGate("speech", [], {});
    expect(g.canContinue).toBe(true);
    expect(g.reason).toBeTruthy();
  });
});

describe("every other step", () => {
  it("can be skipped, except Welcome and Ready which have nothing to skip", () => {
    for (const s of ["import", "audio", "glossary", "overlay", "startup"] as const) {
      expect(stepGate(s, [], {}).canSkip).toBe(true);
    }
    expect(stepGate("welcome", [], {}).canSkip).toBe(false);
    expect(stepGate("done", [], {}).canSkip).toBe(false);
  });
});
