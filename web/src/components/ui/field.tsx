import * as React from "react";
import { cn } from "@/lib/utils";
import { AlertCircle } from "lucide-react";

/**
 * A labelled control with optional help and error. The label, help and error
 * are wired to the control by id so a screen reader reads all three.
 */
export function Field({
  id, label, help, error, hint, children, className, labelAside,
}: {
  id: string;
  label: React.ReactNode;
  help?: React.ReactNode;
  error?: string | null;
  hint?: React.ReactNode;
  labelAside?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("grid gap-1.5", className)}>
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-sm font-medium text-fg">{label}</label>
        {labelAside}
      </div>
      {children}
      {error ? (
        <p id={`${id}-error`} className="flex items-start gap-1.5 text-xs text-danger" role="alert">
          <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>{error}</span>
        </p>
      ) : hint ? (
        <p className="text-xs text-fgMuted">{hint}</p>
      ) : null}
      {help && <p id={`${id}-help`} className="text-xs leading-relaxed text-fgMuted">{help}</p>}
    </div>
  );
}
