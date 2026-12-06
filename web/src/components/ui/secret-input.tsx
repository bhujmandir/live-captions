import * as React from "react";
import { Eye, EyeOff, ClipboardPaste, Loader2, Check, AlertCircle, Lock } from "lucide-react";
import { cn } from "@/lib/utils";
import { inputClass } from "./input";
import { Button } from "./button";
import type { TestResult } from "@/app-api";

/**
 * A key field. The server never sends a secret back, so "set" is shown as a
 * state, not as dots pretending to be the key. Typing stages a replacement.
 * Test runs one cheap authenticated request and shows the answer inline, with
 * how long it took.
 */
export function SecretInput({
  id, value, isSet, locked, onChange, onTest, placeholder, invalid, describedBy,
}: {
  id: string;
  value: string;
  isSet: boolean;
  locked?: boolean;
  onChange: (v: string) => void;
  onTest?: (typed: string | undefined) => Promise<TestResult>;
  placeholder?: string;
  invalid?: boolean;
  describedBy?: string;
}) {
  const [reveal, setReveal] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [result, setResult] = React.useState<TestResult | null>(null);
  const canPaste = typeof navigator !== "undefined" && !!navigator.clipboard?.readText;

  React.useEffect(() => { setResult(null); }, [value]);

  const paste = async () => {
    try {
      const t = (await navigator.clipboard.readText()).trim();
      if (t) onChange(t);
    } catch { /* the browser refused; typing still works */ }
  };

  const test = async () => {
    if (!onTest) return;
    setTesting(true);
    setResult(null);
    try {
      setResult(await onTest(value.trim() || undefined));
    } catch (e: any) {
      setResult({ ok: false, message: e?.message ? String(e.message) : "The test could not run." });
    } finally {
      setTesting(false);
    }
  };

  const ph = locked
    ? "Set by environment variable"
    : isSet ? "Saved. Type to replace it" : (placeholder ?? "Paste the key");

  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          {isSet && !value && (
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 inline-flex items-center gap-1.5 text-sm text-fgMuted">
              {locked ? <Lock className="h-3.5 w-3.5" aria-hidden /> : <Check className="h-3.5 w-3.5 text-success" aria-hidden />}
            </span>
          )}
          <input
            id={id}
            type={reveal ? "text" : "password"}
            value={value}
            disabled={locked}
            onChange={(e) => onChange(e.target.value)}
            placeholder={ph}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            className={cn(inputClass, "pr-[68px] font-mono text-[13px] placeholder:font-ui placeholder:text-sm", isSet && !value && "pl-8")}
          />
          <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center">
            {canPaste && !locked && (
              <button type="button" onClick={paste} title="Paste from clipboard" aria-label="Paste from clipboard"
                className="grid h-7 w-7 place-items-center rounded text-fgSubtle hover:bg-elevated hover:text-fg focus-visible:outline-none focus-visible:shadow-focus">
                <ClipboardPaste className="h-3.5 w-3.5" />
              </button>
            )}
            <button type="button" onClick={() => setReveal((r) => !r)} disabled={!value}
              title={reveal ? "Hide" : "Show what you typed"} aria-label={reveal ? "Hide key" : "Show key"} aria-pressed={reveal}
              className="grid h-7 w-7 place-items-center rounded text-fgSubtle hover:bg-elevated hover:text-fg disabled:opacity-40 focus-visible:outline-none focus-visible:shadow-focus">
              {reveal ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
        {onTest && (
          <Button variant="secondary" onClick={test} disabled={testing || (!value.trim() && !isSet)}
            title={value.trim() ? "Test the key you typed" : "Test the saved key"}>
            {testing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
            {testing ? "Testing" : "Test"}
          </Button>
        )}
      </div>
      {result && (
        <p role="status" className={cn("flex items-start gap-1.5 text-xs animate-fade-in", result.ok ? "text-success" : "text-danger")}>
          {result.ok ? <Check className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden /> : <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />}
          <span>
            {result.message}
            {typeof result.latency_ms === "number" && (
              <span className="text-fgMuted tabular"> ({Math.round(result.latency_ms)} ms)</span>
            )}
          </span>
        </p>
      )}
    </div>
  );
}
