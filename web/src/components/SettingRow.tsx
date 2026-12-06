import { useEffect, useState } from "react";
import type { SettingDef, SettingValue, TestResult } from "@/app-api";
import { appApi } from "@/app-api";
import {
  effectiveValue, isLocked, isStaged, canReset, parseInput, describeDefault, splitHelp, searchNeedsHelpOpen, type Draft,
} from "@/settings-form";
import { Input, Select } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Segmented } from "@/components/ui/segmented";
import { SecretInput } from "@/components/ui/secret-input";
import { Lock, RotateCcw, AlertCircle, X } from "lucide-react";
import { cn } from "@/lib/utils";

/** Which key-test service a secret setting belongs to, if any. */
export function testServiceFor(key: string): "sarvam" | "gemini" | null {
  if (key === "SARVAM_API_KEY") return "sarvam";
  if (key === "GEMINI_API_KEY") return "gemini";
  return null;
}

/**
 * One generated setting: label, help, the control its type calls for, the
 * default, Reset, and the lock when the environment sets it. Edits are staged
 * through `onStage`; nothing is written until the form's Save.
 */
export function SettingRow({
  def, draft, error, onStage, onReset, compact, query = "",
}: {
  def: SettingDef;
  draft: Draft;
  error?: string;
  onStage: (def: SettingDef, value: SettingValue) => void;
  onReset: (def: SettingDef) => void;
  compact?: boolean;
  /** The Preferences search, so help hiding a match opens by itself. */
  query?: string;
}) {
  const id = `set-${def.key}`;
  const locked = isLocked(def);
  const staged = isStaged(def, draft);
  const value = effectiveValue(def, draft);
  const [localError, setLocalError] = useState<string | null>(null);
  const shownError = error ?? localError;
  const defaultHint = describeDefault(def);
  const describedBy = [shownError ? `${id}-error` : "", def.help ? `${id}-help` : ""].filter(Boolean).join(" ") || undefined;
  const stacked = def.type === "secret" || def.type === "path" || def.type === "string" || (def.type === "enum" && (def.choices?.length ?? 0) > 3);

  const control = (() => {
    switch (def.type) {
      case "bool":
        return (
          <Switch
            id={id}
            checked={!!value}
            disabled={locked}
            onCheckedChange={(v) => onStage(def, v)}
            aria-describedby={describedBy}
          />
        );
      case "enum": {
        const choices = def.choices ?? [];
        if (choices.length > 0 && choices.length <= 3) {
          return (
            <Segmented
              aria-label={def.label}
              size="sm"
              disabled={locked}
              value={String(value ?? "")}
              onChange={(v) => onStage(def, v)}
              options={choices.map((c) => ({ value: String(c.value), label: c.label }))}
            />
          );
        }
        return (
          <Select id={id} value={String(value ?? "")} disabled={locked} aria-describedby={describedBy}
            onChange={(e) => onStage(def, e.target.value)} className="max-w-[360px]">
            {choices.map((c) => <option key={String(c.value)} value={String(c.value)}>{c.label}</option>)}
          </Select>
        );
      }
      case "int":
      case "float":
        return (
          <NumberInput def={def} id={id} value={value} locked={locked} describedBy={describedBy}
            onValid={(v) => { setLocalError(null); onStage(def, v); }}
            onInvalid={(msg, v) => { setLocalError(msg); onStage(def, v); }} invalid={!!shownError} />
        );
      case "color":
        return (
          <div className="flex items-center gap-2">
            <input
              type="color"
              aria-label={`${def.label} colour`}
              value={/^#[0-9a-f]{6}$/i.test(String(value ?? "")) ? String(value) : "#ff8c00"}
              disabled={locked}
              onChange={(e) => onStage(def, e.target.value)}
              className="h-9 w-10 cursor-pointer rounded-md border border-border bg-transparent disabled:cursor-not-allowed"
            />
            <Input id={id} value={String(value ?? "")} disabled={locked} aria-describedby={describedBy}
              aria-invalid={!!shownError || undefined} className="w-[130px] font-mono text-[13px]"
              onChange={(e) => {
                const r = parseInput(def, e.target.value);
                setLocalError(r.error ?? null);
                onStage(def, r.value);
              }} />
          </div>
        );
      case "secret": {
        const svc = testServiceFor(def.key);
        const typed = staged && typeof draft[def.key] === "string" ? String(draft[def.key]) : "";
        const cleared = staged && draft[def.key] === null;
        return (
          <SecretInput
            id={id}
            value={typed}
            isSet={!!def.is_set && !cleared}
            locked={locked}
            invalid={!!shownError}
            describedBy={describedBy}
            onChange={(v) => onStage(def, v)}
            onTest={svc ? (k): Promise<TestResult> => appApi.testKey(svc, k) : undefined}
          />
        );
      }
      case "path":
      case "string":
      default:
        return (
          <Input id={id} value={String(value ?? "")} disabled={locked} aria-describedby={describedBy}
            aria-invalid={!!shownError || undefined}
            placeholder={def.default != null && def.default !== "" ? String(def.default) : undefined}
            className={cn(def.type === "path" && "font-mono text-[13px]")}
            onChange={(e) => onStage(def, e.target.value)} />
        );
    }
  })();

  return (
    <div
      className={cn(
        "group relative grid gap-2 py-4",
        !compact && "border-b border-line last:border-b-0",
      )}
      data-setting={def.key}
    >
      {staged && <span aria-hidden className="absolute -left-4 top-5 h-1.5 w-1.5 rounded-full bg-accent" title="Unsaved" />}
      <div className={cn("grid gap-x-6 gap-y-2", stacked ? "" : "grid-cols-[minmax(0,1fr)_auto] items-start")}>
        <div className="grid gap-1 min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <label htmlFor={def.type === "enum" && (def.choices?.length ?? 0) <= 3 ? undefined : id} className="text-sm font-medium text-fg">
              {def.label}
            </label>
            {def.applies === "restart" && (
              <span className="text-2xs text-fgSubtle" title="Takes effect when the engine restarts">applies after restart</span>
            )}
            {def.applies === "session" && (
              <span className="text-2xs text-fgSubtle" title="Takes effect at the next Start">applies at next Start</span>
            )}
            {locked && (
              <span className="inline-flex items-center gap-1 rounded bg-elevated px-1.5 py-px text-2xs text-fgMuted">
                <Lock className="h-3 w-3" aria-hidden /> Set by environment variable
              </span>
            )}
          </div>
          {def.help && <Help id={`${id}-help`} text={def.help} forceOpen={searchNeedsHelpOpen(def, query)} />}
        </div>
        <div className={cn("flex items-center gap-2", !stacked && "justify-self-end pt-0.5")}>
          <div className={cn(stacked && "flex-1 max-w-[560px]")}>{control}</div>
          {def.unit && def.type !== "int" && def.type !== "float" && <span className="text-xs text-fgSubtle">{def.unit}</span>}
        </div>
      </div>
      <div className="flex min-h-4 flex-wrap items-center gap-x-3 text-2xs text-fgSubtle">
        {shownError ? (
          <span id={`${id}-error`} role="alert" className="inline-flex items-center gap-1 text-xs text-danger">
            <AlertCircle className="h-3.5 w-3.5" aria-hidden /> {shownError}
          </span>
        ) : (
          <>
            {defaultHint && <span>{defaultHint}</span>}
            <code className="font-mono text-[10.5px] text-fgSubtle/80">{def.key}</code>
          </>
        )}
        {canReset(def, draft) && (
          <button
            type="button"
            onClick={() => onReset(def)}
            className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-fgMuted hover:bg-elevated hover:text-fg focus-visible:outline-none focus-visible:shadow-focus"
          >
            {def.type === "secret" ? <X className="h-3 w-3" aria-hidden /> : <RotateCcw className="h-3 w-3" aria-hidden />}
            {def.type === "secret" ? "Remove saved key" : "Reset to default"}
          </button>
        )}
        {staged && draft[def.key] === null && <span className="text-accentInk">Resets on save</span>}
      </div>
    </div>
  );
}

function NumberInput({
  def, id, value, locked, describedBy, onValid, onInvalid, invalid,
}: {
  def: SettingDef;
  id: string;
  value: SettingValue;
  locked: boolean;
  describedBy?: string;
  onValid: (v: SettingValue) => void;
  onInvalid: (msg: string, raw: SettingValue) => void;
  invalid: boolean;
}) {
  const [text, setText] = useState(value == null ? "" : String(value));
  // Follow the value from outside (a reset, a discard) without fighting the
  // keyboard: "2." is a fine thing to be halfway through typing.
  useEffect(() => {
    setText((t) => (t.trim() !== "" && Number(t) === value ? t : value == null ? "" : String(value)));
  }, [value]);
  return (
    <div className="flex items-center gap-2">
      <Input
        id={id}
        inputMode={def.type === "int" ? "numeric" : "decimal"}
        value={text}
        disabled={locked}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        className="w-[110px] text-right tabular"
        onChange={(e) => {
          setText(e.target.value);
          const r = parseInput(def, e.target.value);
          if (r.error) onInvalid(r.error, r.value ?? e.target.value);
          else onValid(r.value);
        }}
      />
      {/* A fixed slot, so inputs line up down the page whatever the unit. */}
      <span className="w-[68px] shrink-0 text-xs text-fgSubtle">{def.unit ?? ""}</span>
    </div>
  );
}

/**
 * The first sentence of a setting's help, with the rest behind "More".
 * The rest is visually hidden, not removed, so the input's
 * aria-describedby still reads the whole help to a screen reader.
 */
function Help({ id, text, forceOpen }: { id: string; text: string; forceOpen: boolean }) {
  const { lead, rest } = splitHelp(text);
  const [open, setOpen] = useState(false);
  const shown = open || forceOpen;
  return (
    <p id={id} className="max-w-[68ch] text-xs leading-relaxed text-fgMuted">
      <HelpText text={lead} />
      {rest && (
        <>
          {" "}
          <span className={shown ? undefined : "sr-only"}><HelpText text={rest} />{" "}</span>
          {!forceOpen && (
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              aria-expanded={shown}
              className="rounded px-0.5 font-medium text-fg/80 underline decoration-fgSubtle/60 underline-offset-2 hover:text-fg hover:decoration-fg focus-visible:outline-none focus-visible:shadow-focus"
            >
              {shown ? "Less" : "More"}
            </button>
          )}
        </>
      )}
    </p>
  );
}

/** Help text with its URLs made into links. The desktop shell opens a
 *  target=_blank link in the system browser, never in the app window. */
function HelpText({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s)]+[^\s).,;:])/g);
  return (
    <>
      {parts.map((p, i) => i % 2 === 1 ? (
        <a key={i} href={p} target="_blank" rel="noopener noreferrer"
          className="text-fg underline decoration-fgSubtle underline-offset-2 hover:decoration-fg">
          {p.replace(/^https?:\/\//, "").replace(/\/$/, "")}
        </a>
      ) : p)}
    </>
  );
}
