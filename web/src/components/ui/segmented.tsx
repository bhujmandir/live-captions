import * as React from "react";
import { cn } from "@/lib/utils";

export type SegmentedOption<T extends string> = {
  value: T;
  label: React.ReactNode;
  title?: string;
  disabled?: boolean;
};

/**
 * A small set of mutually exclusive choices, all visible at once.
 * A radiogroup: arrow keys move between options, as a screen reader expects.
 */
export function Segmented<T extends string>({
  value, onChange, options, disabled, size = "default", className, "aria-label": ariaLabel,
}: {
  value: T;
  onChange: (v: T) => void;
  options: SegmentedOption<T>[];
  disabled?: boolean;
  size?: "default" | "sm";
  className?: string;
  "aria-label"?: string;
}) {
  const refs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const enabled = options.filter((o) => !o.disabled && !disabled);
  const onKey = (e: React.KeyboardEvent) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const idx = enabled.findIndex((o) => o.value === value);
    let next = idx;
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + enabled.length) % enabled.length;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % enabled.length;
    if (e.key === "Home") next = 0;
    if (e.key === "End") next = enabled.length - 1;
    const opt = enabled[next];
    if (!opt) return;
    onChange(opt.value);
    refs.current[options.indexOf(opt)]?.focus();
  };
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={onKey}
      className={cn(
        "inline-flex items-stretch rounded-md border border-line bg-sunken/70 p-[3px]",
        size === "sm" ? "h-8" : "h-9",
        disabled && "opacity-50",
        className,
      )}
    >
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            title={o.title}
            disabled={disabled || o.disabled}
            onClick={() => onChange(o.value)}
            className={cn(
              "inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[5px] px-3",
              size === "sm" ? "text-xs" : "text-sm",
              "transition-[background-color,color,box-shadow] duration-fast ease-out",
              "focus-visible:outline-none focus-visible:shadow-focus",
              "disabled:cursor-not-allowed",
              on ? "bg-elevated text-fg font-medium shadow-raise" : "text-fgMuted hover:text-fg",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
