import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { appApi, ApiError, type ImportResult, type SettingDef, type SettingValue, type SettingsPayload } from "@/app-api";
import { stage, putBody, fieldErrors, effectiveValue, type Draft } from "@/settings-form";
import {
  stepsFor, stepGate, nextStep, prevStep, progress, STEP_TITLES, keyNeeds, serviceChoice,
  secretWillBeSet, SPEECH_KEY, TRANSLATOR_KEY, type StepId,
} from "@/onboarding";
import { useStore } from "@/store";
import { useShell } from "@/shell/app-state";
import { DESKTOP, INSETS } from "@/shell/window-chrome";
import { PortBanner } from "@/shell/PortBanner";
import type { DesktopPrefs } from "@/desktop";
import { useDevices } from "./useDevices";
import { DevicePicker } from "@/components/DevicePicker";
import { LevelMeter } from "@/components/LevelMeter";
import { OverlayUrlCard } from "@/components/OverlayUrlCard";
import { testServiceFor } from "@/components/SettingRow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { SecretInput } from "@/components/ui/secret-input";
import { Notice, Skeleton, BreakablePath } from "@/components/ui/misc";
import {
  Check, AlertCircle, AlertTriangle, Loader2, BookOpenText, ArrowLeft, Info, CircleCheck, FolderInput,
} from "lucide-react";
import { cn } from "@/lib/utils";

// First-run setup, full window. Shown when GET /api/app says first_run, and
// from Preferences > About. Every step can be skipped except Speech while the
// key that does the listening is missing (see onboarding.ts).

export default function Onboarding() {
  const steps = useMemo(() => stepsFor({ desktop: !!DESKTOP }), []);
  const [step, setStep] = useState<StepId>("welcome");
  const [payload, setPayload] = useState<SettingsPayload | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Run again after setup was finished, every step is open from the start:
  // someone back to change the glossary should not click through the keys.
  const [visited, setVisited] = useState<Set<StepId>>(() =>
    useShell.getState().info?.first_run === false ? new Set(steps) : new Set(["welcome"]));
  const [overlayCopied, setOverlayCopied] = useState(false);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const close = useShell((s) => s.setOnboardingOpen);
  const loadInfo = useShell((s) => s.loadInfo);
  const setTab = useStore((s) => s.setTab);

  const loadSettings = useCallback(async () => {
    try { setPayload(await appApi.settings()); setSettingsError(null); }
    catch (e) { setSettingsError((e as Error).message); }
  }, []);
  useEffect(() => { loadSettings(); }, [loadSettings]);

  useEffect(() => { headingRef.current?.focus(); }, [step]);

  const all = payload?.settings ?? [];
  const gate = stepGate(step, all, draft);
  const i = steps.indexOf(step);

  const onStage = (def: SettingDef, v: SettingValue) => {
    setDraft((d) => stage(d, def, v));
    setErrors((e) => { if (!e[def.key]) return e; const n = { ...e }; delete n[def.key]; return n; });
  };

  const go = (to: StepId | null) => {
    if (!to) return;
    setSaveError(null);
    setStep(to);
    setVisited((v) => new Set(v).add(to));
  };

  // Staged values are written when the operator moves on, all or nothing.
  const persist = async (): Promise<boolean> => {
    if (Object.keys(draft).length === 0) return true;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await appApi.saveSettings(putBody(draft, all).values);
      setPayload(res);
      setDraft({});
      setErrors({});
      if (res.restart_pending) useShell.getState().setRestartPending(true);
      return true;
    } catch (e) {
      const err = e as ApiError;
      const fe = fieldErrors(err.body);
      setErrors(fe);
      setSaveError(Object.keys(fe).length ? "Fix the marked fields to continue. Nothing was saved." : `${err.message} Nothing was saved.`);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const onContinue = async () => {
    if (!gate.canContinue || saving) return;
    if (!(await persist())) return;
    if (step === "done") { await finish(); return; }
    go(nextStep(steps, step));
  };

  const finish = async () => {
    setSaving(true);
    try { await appApi.completeOnboarding(); } catch { /* a server without it still opens the app */ }
    setSaving(false);
    await loadInfo();
    setTab("live");
    close(false);
  };

  // Ctrl/Cmd+Enter continues from anywhere, including from inside a field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); onContinue(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const continueLabel = step === "welcome" ? "Begin" : step === "done" ? "Open Live" : "Continue";

  return (
    <div className="app-root fixed inset-0 z-50 flex flex-col bg-bg animate-fade-in" role="dialog" aria-modal="true" aria-label="Set up Live Captions">
      <div className={cn("h-12 shrink-0", DESKTOP && "drag-region")} style={{ paddingLeft: INSETS.left, paddingRight: INSETS.right }}>
        <div className="flex h-full items-center justify-end px-6">
          <Button variant="ghost" size="sm" onClick={() => close(false)}>Finish later</Button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-[264px_minmax(0,1fr)]">
        {/* ── Steps ─────────────────────────────────────── */}
        <aside className="flex min-h-0 flex-col border-r border-line px-6 pb-6">
          <p className="text-sm font-semibold text-fg">Set up</p>
          <p className="mb-6 text-xs text-fgMuted">About five minutes. Everything here can be changed later in Preferences.</p>
          <ol className="grid gap-0.5">
            {steps.map((s, n) => {
              const done = n < i;
              const active = s === step;
              const reachable = visited.has(s) || n <= i;
              return (
                <li key={s}>
                  <button
                    type="button"
                    disabled={!reachable || saving}
                    onClick={() => go(s)}
                    aria-current={active ? "step" : undefined}
                    className={cn(
                      "flex h-9 w-full items-center gap-3 rounded-md px-2 text-left text-sm transition-colors duration-fast",
                      "focus-visible:outline-none focus-visible:shadow-focus disabled:cursor-default",
                      active ? "bg-elevated text-fg font-medium" : reachable ? "text-fgMuted hover:bg-elevated/60 hover:text-fg" : "text-fgSubtle",
                    )}
                  >
                    <span className={cn(
                      "grid h-5 w-5 shrink-0 place-items-center rounded-full text-2xs tabular",
                      done ? "bg-fg text-bg" : active ? "border border-accent text-accentInk" : "border border-border text-fgSubtle",
                    )}>
                      {done ? <Check className="h-3 w-3" aria-hidden /> : n + 1}
                    </span>
                    <span className="truncate">{STEP_TITLES[s]}</span>
                  </button>
                </li>
              );
            })}
          </ol>
          <div className="flex-1" />
          <div className="grid gap-1.5">
            <div className="h-1 overflow-hidden rounded-full bg-elevated" role="progressbar"
              aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={i + 1} aria-label="Setup progress">
              <div className="h-full rounded-full bg-accent transition-[width] duration-slow ease-out"
                style={{ width: `${Math.max(4, progress(steps, step) * 100)}%` }} />
            </div>
            <p className="text-2xs text-fgSubtle tabular">Step {i + 1} of {steps.length}</p>
          </div>
        </aside>

        {/* ── Content ───────────────────────────────────── */}
        <div className="flex min-h-0 flex-col">
          {/* This layer covers the app's port banner, so setup shows its own:
              the same one, above the step, below the "Finish later" bar. */}
          <PortBanner inline />
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div key={step} className="mx-auto grid max-w-[600px] gap-6 px-10 pb-10 pt-4 animate-rise-in">
              <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-semibold text-fg outline-none">
                {HEADINGS[step]}
              </h1>
              {step === "welcome" && <WelcomeStep />}
              {step === "import" && <ImportStep onImported={loadSettings} />}
              {step === "speech" && (
                <SpeechStep all={all} draft={draft} errors={errors} onStage={onStage}
                  loading={!payload && !settingsError} loadError={settingsError} />
              )}
              {step === "audio" && <AudioStep />}
              {step === "glossary" && <GlossaryStep all={all} />}
              {step === "overlay" && <OverlayStep onCopied={() => setOverlayCopied(true)} />}
              {step === "startup" && <StartupStep />}
              {step === "done" && <DoneStep all={all} draft={draft} overlayCopied={overlayCopied} />}
              {saveError && <Notice tone="fault" icon={AlertCircle} title="Not saved">{saveError}</Notice>}
            </div>
          </div>

          <footer className="shrink-0 border-t border-line px-10 py-4">
            <div className="mx-auto flex max-w-[600px] items-center gap-3">
              {prevStep(steps, step) && (
                <Button variant="ghost" onClick={() => go(prevStep(steps, step))} disabled={saving}>
                  <ArrowLeft className="h-4 w-4" aria-hidden /> Back
                </Button>
              )}
              <div className="min-w-0 flex-1 text-right text-xs text-fgMuted">
                {!gate.canContinue && gate.reason}
              </div>
              {gate.canSkip && (
                <Button variant="ghost" onClick={() => { setDraft({}); setErrors({}); go(nextStep(steps, step)); }} disabled={saving}>
                  Skip
                </Button>
              )}
              <Button variant="primary" onClick={onContinue} disabled={!gate.canContinue || saving} className="min-w-[120px]">
                {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
                {continueLabel}
              </Button>
            </div>
          </footer>
        </div>
      </div>
    </div>
  );
}

const HEADINGS: Record<StepId, string> = {
  welcome:  "Subtitles for the hall, a few seconds behind the speaker",
  import:   "Bring settings from an earlier installation",
  speech:   "Choose who listens and who translates",
  audio:    "Choose the input the speech comes in on",
  glossary: "The glossary",
  overlay:  "Put the overlay into your video mixer",
  startup:  "When this computer starts",
  done:     "Ready to caption",
};

function WelcomeStep() {
  return (
    <div className="grid gap-6">
      <p className="text-base text-fgMuted">
        Speech comes in from the desk, is translated, and appears on the overlay your video mixer puts over the picture.
        The sabha reads two whole lines at a time.
      </p>
      {/* The thing itself: a frame of the hall screen with two lines on the panel. */}
      <div className="relative overflow-hidden rounded-xl bg-[#0a0a0d] ring-1 ring-line" style={{ aspectRatio: "16 / 7" }}>
        <div aria-hidden className="absolute inset-0 bg-[radial-gradient(120%_90%_at_50%_0%,hsl(250_10%_16%)_0%,transparent_60%)]" />
        <div className="absolute inset-x-[9%] bottom-[12%] rounded-[10px] bg-black/40 px-[3.5%] py-[2.5%]">
          <p className="text-[clamp(14px,2.3vw,22px)] font-medium leading-[1.3] text-white [text-shadow:0_2px_10px_rgba(0,0,0,.8)]">
            The sabha reads each line whole,
          </p>
          <p className="text-[clamp(14px,2.3vw,22px)] font-medium leading-[1.3] text-white [text-shadow:0_2px_10px_rgba(0,0,0,.8)]">
            never a sentence building itself.
          </p>
        </div>
        <span className="absolute bottom-[3%] right-[3%] text-[10px] text-white/45">AI-generated subtitles</span>
      </div>
      <ol className="grid gap-2 text-sm text-fgMuted">
        <li>Bring across settings from an earlier installation, if there is one.</li>
        <li>Add the keys for the speech and translation services, and test them.</li>
        <li>Choose the audio input, and check its level.</li>
        <li>Check the glossary, and copy the overlay URL into your video mixer.</li>
      </ol>
    </div>
  );
}

function ImportStep({ onImported }: { onImported: () => void }) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (!path.trim()) return;
    setBusy(true); setError(null); setResult(null);
    try {
      const res = await appApi.importFrom(path.trim());
      setResult(res);
      if (res.restart_pending) useShell.getState().setRestartPending(true);
      onImported();
    }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const placeholder = DESKTOP?.platform === "win32" ? "C:\\live-captions" : "/path/to/live-captions";
  return (
    <div className="grid gap-5">
      <p className="text-base text-fgMuted">
        If this computer already runs captions from a folder, point at that folder or its <code className="font-mono text-sm">.env</code> file.
        Keys are copied into this app's settings; word rules, YouTube feeds, caption profiles and the glossary are copied only where
        this app has none yet. Nothing is overwritten, and the old folder is left as it is.
      </p>
      <div className="grid gap-1.5">
        <label htmlFor="import-path" className="text-sm font-medium text-fg">Folder or .env file</label>
        <div className="flex gap-2">
          <Input id="import-path" value={path} onChange={(e) => setPath(e.target.value)} placeholder={placeholder}
            className="font-mono text-[13px]" onKeyDown={(e) => { if (e.key === "Enter") run(); }} spellCheck={false} />
          <Button variant="secondary" onClick={run} disabled={!path.trim() || busy}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <FolderInput className="h-4 w-4" aria-hidden />}
            Import
          </Button>
        </div>
      </div>
      {error && <Notice tone="fault" icon={AlertCircle} title="Nothing imported">{error}</Notice>}
      {result && (
        <Notice tone={result.imported.length || result.copied.length ? "ok" : "info"} icon={result.imported.length || result.copied.length ? CircleCheck : Info}
          title={result.imported.length || result.copied.length ? "Imported" : "Nothing new to import"}>
          <ImportList label="Settings" items={result.imported} />
          <ImportList label="Files copied" items={result.copied} />
          <ImportList label="Left alone" items={result.skipped} />
        </Notice>
      )}
      <p className="text-sm text-fgSubtle">A new computer has nothing to import: skip this step.</p>
    </div>
  );
}

function ImportList({ label, items }: { label: string; items: string[] }) {
  if (!items?.length) return null;
  return (
    <div className="mt-1.5">
      <p className="text-fg">{label}</p>
      {/* One per line: a skipped entry carries its reason, "NAME (reason)". */}
      <ul className="mt-0.5 grid gap-0.5">
        {items.map((it) => <li key={it} className="font-mono text-[12px]">{it}</li>)}
      </ul>
    </div>
  );
}

const SERVICE_COPY: Record<string, Record<string, string>> = {
  [SPEECH_KEY]: {
    sarvam: "The service these captions have run on in the hall. Hears Gujarati and the other Indian languages.",
    gemini: "Has not yet been used for a real katha. Replay a recording through it before the hall relies on it.",
  },
  [TRANSLATOR_KEY]: {
    gemini: "Reads the glossary with every line, which is where the terminology quality comes from.",
    sarvam: "Needs no second key, but it does not read the glossary.",
  },
};

/** "Gemini Live (experimental, untested live)" reads as a name and a note. */
function ChoiceName({ label }: { label: string }) {
  const m = /^(.*?)\s*\((.+)\)\s*$/.exec(label);
  if (!m) return <span>{label}</span>;
  return (
    <span className="grid gap-0.5">
      <span>{m[1]}</span>
      <span className="text-2xs font-normal text-fgSubtle">{m[2].charAt(0).toUpperCase() + m[2].slice(1)}</span>
    </span>
  );
}

function ChoiceCards({ def, draft, onStage }: { def: SettingDef | undefined; draft: Draft; onStage: (d: SettingDef, v: SettingValue) => void }) {
  if (!def) return null;
  const value = String(effectiveValue(def, draft) ?? "");
  const choices = def.choices ?? [];
  const locked = def.source === "environment";
  return (
    <fieldset className="grid gap-2" disabled={locked}>
      <legend className="mb-2 text-sm font-medium text-fg">
        {def.label}
        {locked && <span className="ml-2 text-2xs font-normal text-fgMuted">Set by environment variable</span>}
      </legend>
      <div className="grid grid-cols-2 gap-2">
        {choices.map((c) => {
          const on = String(c.value) === value;
          return (
            <label key={String(c.value)}
              className={cn(
                "relative grid cursor-pointer gap-1 rounded-lg border p-3.5 transition-[border-color,background-color] duration-fast",
                "has-[:focus-visible]:shadow-focus",
                on ? "border-accent/60 bg-accent/[0.06]" : "border-line bg-surface hover:border-border",
                locked && "cursor-not-allowed opacity-70",
              )}>
              <input type="radio" name={def.key} value={String(c.value)} checked={on} className="sr-only"
                onChange={() => onStage(def, c.value)} />
              <span className="flex items-start justify-between gap-2 text-sm font-medium text-fg">
                <ChoiceName label={c.label} />
                <span aria-hidden className={cn("grid h-4 w-4 place-items-center rounded-full border",
                  on ? "border-accent bg-accent" : "border-border")}>
                  {on && <span className="h-1.5 w-1.5 rounded-full bg-accentFg" />}
                </span>
              </span>
              {SERVICE_COPY[def.key]?.[String(c.value)] && (
                <span className="text-xs leading-relaxed text-fgMuted">{SERVICE_COPY[def.key][String(c.value)]}</span>
              )}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function SpeechStep({ all, draft, errors, onStage, loading, loadError }: {
  all: SettingDef[]; draft: Draft; errors: Record<string, string>;
  onStage: (d: SettingDef, v: SettingValue) => void; loading: boolean; loadError: string | null;
}) {
  if (loading) return <div className="grid gap-3"><Skeleton className="h-24" /><Skeleton className="h-24" /><Skeleton className="h-16" /></div>;
  if (loadError) {
    return (
      <Notice tone="info" icon={Info} title="Keys cannot be set from here">
        The captions server did not describe its settings ({loadError}). Keys stay in its .env file; you can continue.
      </Notice>
    );
  }
  const find = (k: string) => all.find((s) => s.key === k);
  const choice = serviceChoice(all, draft);
  const needs = keyNeeds(choice);
  return (
    <div className="grid gap-7">
      <ChoiceCards def={find(SPEECH_KEY)} draft={draft} onStage={onStage} />
      <ChoiceCards def={find(TRANSLATOR_KEY)} draft={draft} onStage={onStage} />
      <p className="rounded-lg bg-elevated/60 px-3.5 py-3 text-sm text-fgMuted">
        {choice.translator === "sarvam"
          ? "If Mayura cannot answer for a line, the original words go up instead."
          : "If Gemini cannot answer for a line, Mayura takes it; if Mayura cannot either, the original words go up."}{" "}
        A worse caption always beats a blank screen in a full hall.
      </p>
      <div className="grid gap-5">
        {needs.map((n) => {
          const def = find(n.key);
          if (!def) return null;
          const typed = typeof draft[n.key] === "string" ? String(draft[n.key]) : "";
          const svc = testServiceFor(n.key);
          const set = secretWillBeSet(all, draft, n.key);
          return (
            <div key={n.key} className="grid gap-1.5">
              <div className="flex items-baseline justify-between gap-3">
                <label htmlFor={`ob-${n.key}`} className="text-sm font-medium text-fg">{def.label}</label>
                <span className={cn("text-2xs", n.required && !set ? "text-warn" : "text-fgSubtle")}>
                  {n.required ? (set ? "Required, entered" : "Required") : "Optional"}
                </span>
              </div>
              <SecretInput
                id={`ob-${n.key}`}
                value={typed}
                isSet={!!def.is_set}
                locked={def.source === "environment"}
                invalid={!!errors[n.key]}
                onChange={(v) => onStage(def, v)}
                onTest={svc ? (k) => appApi.testKey(svc, k) : undefined}
              />
              {errors[n.key]
                ? <p className="flex items-center gap-1.5 text-xs text-danger" role="alert"><AlertCircle className="h-3.5 w-3.5" aria-hidden />{errors[n.key]}</p>
                : <p className="text-xs text-fgMuted">{n.why}</p>}
            </div>
          );
        })}
      </div>
      <p className="text-xs text-fgSubtle">
        Keys are kept {"in this computer's keychain where there is one"}, and are only ever sent to the service they belong to.
        Saved when you continue.
      </p>
    </div>
  );
}

function AudioStep() {
  const dev = useDevices();
  const peak = useStore((s) => s.audioPeak);
  const running = useStore((s) => s.running);
  const gatePct = useStore((s) => s.settings.silencePct);
  const setAudioPeak = useStore((s) => s.setAudioPeak);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Listen to the chosen input for as long as this step is open.
  useEffect(() => {
    if (!dev.selected || running) { setListening(false); return; }
    let cancelled = false;
    appApi.monitorStart(dev.selected)
      .then(() => { if (!cancelled) { setListening(true); setError(null); } })
      .catch((e) => { if (!cancelled) { setListening(false); setError((e as Error).message); } });
    return () => {
      cancelled = true;
      appApi.monitorStop().catch(() => {});
      setAudioPeak(null);
    };
  }, [dev.selected, running, setAudioPeak]);

  return (
    <div className="grid gap-5">
      <p className="text-base text-fgMuted">
        Usually the desk's feed into this computer, not a microphone on the laptop. It is remembered by name, so it is found again
        after Windows renumbers the inputs.
      </p>
      <div className="grid gap-1.5">
        <label htmlFor="ob-device" className="text-sm font-medium text-fg">Input</label>
        <DevicePicker id="ob-device" devices={dev.devices} loaded={dev.loaded} selected={dev.selected}
          onChoose={dev.choose} disabled={running} />
        {dev.missing && !dev.selected && (
          <p className="text-xs text-warn">{dev.missing.name} was used before and is not connected now.</p>
        )}
      </div>
      <div className="grid gap-2 rounded-lg border border-line bg-surface p-4">
        <p className="text-sm font-medium text-fg">Level</p>
        <LevelMeter peak={peak} threshold={gatePct / 100} active={listening || running} />
        <p className="text-xs text-fgMuted">
          {running
            ? "Captions are capturing, so this shows the live input."
            : listening
              ? "Speak, or play the desk feed. The bar should pass the mark while someone talks; below it, audio is treated as silence."
              : "Choose an input to see its level."}
        </p>
      </div>
      {error && <Notice tone="fault" icon={AlertCircle} title="The input did not open">{error}</Notice>}
      {DESKTOP?.platform === "darwin" && (
        <p className="text-xs text-fgSubtle">On a Mac, a meter stuck at nothing usually means microphone permission: System Settings, Privacy and Security, Microphone.</p>
      )}
    </div>
  );
}

function GlossaryStep({ all }: { all: SettingDef[] }) {
  const info = useShell((s) => s.info);
  const g = info?.glossary;
  const pathDef = all.find((s) => s.key === "CAPTION_GLOSSARY");
  const path = g?.path || (pathDef ? String(effectiveValue(pathDef, {}) ?? "") : "");
  return (
    <div className="grid gap-5">
      <p className="text-base text-fgMuted">
        The glossary is the list of Gujarati terms and the English each one should become, with a short brief describing the occasion.
        It goes to the translator with every line. It is the whole difference between a briefed translation and a guess.
      </p>
      <div className="flex items-start gap-3 rounded-lg border border-line bg-surface p-4">
        <BookOpenText className={cn("mt-0.5 h-5 w-5 shrink-0", g?.loaded === false ? "text-warn" : "text-fgMuted")} aria-hidden />
        <div className="grid gap-1">
          <p className="text-sm font-semibold text-fg">
            {g == null ? "Glossary" : g.loaded
              ? `Loaded${typeof g.terms === "number" ? `, ${g.terms} terms` : ""}${g.has_brief ? " and a brief" : ""}`
              : "Not loaded"}
          </p>
          {path && <code className="font-mono text-[12px] text-fgMuted"><BreakablePath path={path} /></code>}
          {g?.error && <p className="text-xs text-danger">{g.error}</p>}
          {g == null && <p className="text-xs text-fgMuted">This server does not report how many terms it loaded. The server log names the count at each Start.</p>}
        </div>
      </div>
      <Notice tone="warn" icon={AlertTriangle} title="No one who reads Gujarati has reviewed it yet">
        A developer chose these terms from published translations. Until a Gujarati reader checks them, treat the terminology as
        unverified, however fluent the English looks.
      </Notice>
    </div>
  );
}

function OverlayStep({ onCopied }: { onCopied: () => void }) {
  return (
    <div className="grid gap-5">
      <p className="text-base text-fgMuted">
        Your video mixer draws the captions from a browser input that loads this URL. A profile keeps the URL short, and lets the look be
        changed later from the Appearance screen without anyone editing the URL in the mixer.
      </p>
      <div className="grid gap-2">
        <span className="text-sm font-medium text-fg">Overlay URL</span>
        {/* The profiles are the server's, so the choice lists what this
            install has: usually hall, for the lower part of the picture. */}
        <OverlayUrlCard onCopied={onCopied} />
      </div>
      <ol className="grid gap-3 text-sm">
        {[
          "In your video mixer, add a browser input (or browser source). Paste the URL.",
          "Size it to the production's resolution, normally 1920 × 1080.",
          "Put it over the picture, and look at it in preview before it goes to program.",
        ].map((t, n) => (
          <li key={n} className="flex gap-3">
            <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full border border-border text-2xs text-fgMuted tabular">{n + 1}</span>
            <span className="text-fg">{t}</span>
          </li>
        ))}
      </ol>
      <Notice tone="info" icon={Info} title="The mixer's browser may be old">
        A browser input can run a browser years older than the one on this screen. Check the overlay in the mixer's own preview: what works
        here has not worked until it works there.
      </Notice>
    </div>
  );
}

function StartupStep() {
  const [prefs, setPrefs] = useState<DesktopPrefs | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { DESKTOP?.getPrefs().then(setPrefs).catch((e) => setError(String(e?.message || e))); }, []);
  const update = async (p: Partial<DesktopPrefs>) => {
    setPrefs((c) => (c ? { ...c, ...p } : c));
    try { if (DESKTOP) setPrefs(await DESKTOP.setPrefs(p)); } catch (e: any) { setError(String(e?.message || e)); }
  };
  return (
    <div className="grid gap-5">
      <p className="text-base text-fgMuted">
        The overlay in your video mixer only shows captions while the server runs. Starting it at sign-in means a restarted computer is ready
        without anyone remembering to open anything. Closing the window never stops captions; the app stays in the tray.
      </p>
      {error && <Notice tone="fault" icon={AlertCircle}>{error}</Notice>}
      {!prefs ? <Skeleton className="h-28" /> : (
        <div className="grid divide-y divide-line rounded-lg border border-line bg-surface">
          <label className="flex cursor-pointer items-start gap-3 p-4">
            <Switch checked={prefs.launchAtLogin} onCheckedChange={(v) => update({ launchAtLogin: v })} className="mt-0.5" />
            <span className="grid gap-0.5">
              <span className="text-sm font-medium text-fg">Open at sign-in</span>
              <span className="text-xs text-fgMuted">Recommended on the hall computer.</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3 p-4">
            <Switch checked={prefs.startHidden} onCheckedChange={(v) => update({ startHidden: v })} className="mt-0.5" />
            <span className="grid gap-0.5">
              <span className="text-sm font-medium text-fg">Start hidden in the tray</span>
              <span className="text-xs text-fgMuted">The server runs; this window opens from the tray icon.</span>
            </span>
          </label>
        </div>
      )}
    </div>
  );
}

function DoneStep({ all, draft, overlayCopied }: { all: SettingDef[]; draft: Draft; overlayCopied: boolean }) {
  const choice = serviceChoice(all, draft);
  const needs = all.length ? keyNeeds(choice) : [];
  const listenSet = needs.length ? secretWillBeSet(all, draft, needs[0].key) : null;
  const info = useShell((s) => s.info);
  const items: Array<{ ok: boolean | null; text: string }> = [
    { ok: listenSet, text: listenSet === null ? "Keys are managed in the server's .env file." : listenSet ? "A listening key is saved. One that does not work shows on Live as a speech link fault." : "The listening key is missing: captions cannot start." },
    { ok: overlayCopied ? true : null, text: overlayCopied ? "The overlay URL was copied for the video mixer." : "Copy the overlay URL from Live whenever the video mixer needs it." },
    // Loaded is not reviewed: this line never gets a tick.
    { ok: info?.glossary && !info.glossary.loaded ? false : null, text: info?.glossary?.loaded ? "The glossary is loaded. It still needs a Gujarati reader's review." : "Check the glossary before relying on the terminology." },
  ];
  return (
    <div className="grid gap-5">
      <p className="text-base text-fgMuted">
        Open Live and press Start captions. Look at the output itself, in the video mixer or on the stream, to see that captions are on air:
        nothing inside this app can see that.
      </p>
      <ul className="grid gap-2.5">
        {items.map((it, n) => (
          <li key={n} className="flex items-start gap-3 text-sm">
            {it.ok === true
              ? <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-label="Done" />
              : it.ok === false
                ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-label="Needs attention" />
                : <Info className="mt-0.5 h-4 w-4 shrink-0 text-fgSubtle" aria-label="Note" />}
            <span className="text-fg">{it.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
