// First-run setup: which steps there are, and what each needs before the
// operator can move on. Pure, so the one rule that matters — you cannot leave
// setup believing captions will start when the listening key is missing —
// is asserted under node rather than by clicking through.

import type { SettingDef, SettingValue } from "./app-api";
import type { Draft } from "./settings-form";
import { effectiveValue } from "./settings-form";

export type StepId =
  | "welcome" | "import" | "speech" | "audio" | "glossary" | "overlay" | "startup" | "done";

export const STEP_TITLES: Record<StepId, string> = {
  welcome:  "Welcome",
  import:   "Bring settings across",
  speech:   "Speech and translation",
  audio:    "Audio input",
  glossary: "Glossary",
  overlay:  "Overlay in the video mixer",
  startup:  "Startup",
  done:     "Ready",
};

/** The steps, in order. Startup is the shell's, so it exists only on the desktop. */
export function stepsFor(opts: { desktop: boolean }): StepId[] {
  const all: StepId[] = ["welcome", "import", "speech", "audio", "glossary", "overlay", "startup", "done"];
  return opts.desktop ? all : all.filter((s) => s !== "startup");
}

export const SPEECH_KEY = "CAPTION_SPEECH";
export const TRANSLATOR_KEY = "CAPTION_TRANSLATOR";
export const SARVAM_KEY = "SARVAM_API_KEY";
export const GEMINI_KEY = "GEMINI_API_KEY";

function find(all: SettingDef[], key: string): SettingDef | undefined {
  return all.find((s) => s.key === key);
}

/** The value a setting will have once the draft is saved. */
function valueOf(all: SettingDef[], draft: Draft, key: string, fallback: SettingValue): SettingValue {
  const def = find(all, key);
  return def ? effectiveValue(def, draft) : fallback;
}

/** Whether a secret will be set once the draft is saved. */
export function secretWillBeSet(all: SettingDef[], draft: Draft, key: string): boolean {
  if (Object.prototype.hasOwnProperty.call(draft, key)) {
    const v = draft[key];
    return typeof v === "string" && v.trim() !== "";
  }
  return !!find(all, key)?.is_set;
}

export type ServiceChoice = { speech: "sarvam" | "gemini"; translator: "gemini" | "sarvam" };

export function serviceChoice(all: SettingDef[], draft: Draft): ServiceChoice {
  const speech = String(valueOf(all, draft, SPEECH_KEY, "sarvam")) === "gemini" ? "gemini" : "sarvam";
  const translator = String(valueOf(all, draft, TRANSLATOR_KEY, "gemini")) === "sarvam" ? "sarvam" : "gemini";
  return { speech, translator };
}

/** The key without which nothing can be captured at all. */
export function listeningKey(choice: ServiceChoice): string {
  return choice.speech === "gemini" ? GEMINI_KEY : SARVAM_KEY;
}

export type KeyNeed = { key: string; required: boolean; why: string };

/**
 * Which keys the chosen services use, and which of them block a capture.
 *
 * Only the listening key blocks. A missing translator key does not stop
 * captions — the ladder steps down to the next rung, and its bottom rung is
 * the source text itself — so it is a warning, never a gate.
 */
export function keyNeeds(choice: ServiceChoice): KeyNeed[] {
  const needs: KeyNeed[] = [];
  const listen = listeningKey(choice);
  needs.push({
    key: listen,
    required: true,
    why: choice.speech === "gemini"
      ? "Gemini Live does the listening. Without this key nothing can be captured."
      : "Sarvam does the listening. Without this key nothing can be captured.",
  });
  if (choice.translator === "gemini" && listen !== GEMINI_KEY) {
    needs.push({
      key: GEMINI_KEY,
      required: false,
      why: "Gemini translates with the glossary. Without it, lines step down to Sarvam Mayura.",
    });
  }
  if (choice.translator === "sarvam" && listen !== SARVAM_KEY) {
    needs.push({
      key: SARVAM_KEY,
      required: false,
      why: "Sarvam Mayura translates. Without it, lines go up as the source text.",
    });
  }
  if (choice.speech === "gemini" && choice.translator === "gemini") {
    needs.push({
      key: SARVAM_KEY,
      required: false,
      why: "Optional: the Mayura rung of the ladder. Without it, a line Gemini cannot translate goes up as the source text.",
    });
  }
  return needs;
}

/** Whether a capture could start with these settings. */
export function canCapture(all: SettingDef[], draft: Draft): boolean {
  return secretWillBeSet(all, draft, listeningKey(serviceChoice(all, draft)));
}

export type StepGate = { canContinue: boolean; canSkip: boolean; reason?: string };

/**
 * What a step allows. Every step can be skipped except Speech while the key
 * that does the listening is missing: leaving setup there would end on a
 * Start button that cannot work.
 */
export function stepGate(step: StepId, all: SettingDef[], draft: Draft): StepGate {
  if (step === "speech") {
    // A server that cannot describe its settings cannot be gated on them.
    // Say so, and let the operator through rather than trap them in setup.
    if (!find(all, listeningKey(serviceChoice(all, draft)))) {
      return { canContinue: true, canSkip: true, reason: "The captions server did not describe its keys, so they cannot be checked here." };
    }
    if (!canCapture(all, draft)) {
      const key = listeningKey(serviceChoice(all, draft));
      const label = find(all, key)?.label ?? key;
      return { canContinue: false, canSkip: false, reason: `Add the ${label} to continue. Nothing can be captured without it.` };
    }
    return { canContinue: true, canSkip: false };
  }
  if (step === "welcome" || step === "done") return { canContinue: true, canSkip: false };
  return { canContinue: true, canSkip: true };
}

export function nextStep(steps: StepId[], current: StepId): StepId | null {
  const i = steps.indexOf(current);
  return i >= 0 && i < steps.length - 1 ? steps[i + 1] : null;
}

export function prevStep(steps: StepId[], current: StepId): StepId | null {
  const i = steps.indexOf(current);
  return i > 0 ? steps[i - 1] : null;
}

/** Progress through the steps that count, 0..1. Welcome is 0 and Ready is 1. */
export function progress(steps: StepId[], current: StepId): number {
  const i = steps.indexOf(current);
  if (i <= 0) return 0;
  return Math.min(1, i / (steps.length - 1));
}
