import * as React from "react";
import { cn } from "@/lib/utils";
import type { Tone } from "@/status";

/** A section of a screen: a title, an optional line of description, content. */
export function Section({
  title, description, actions, children, className,
}: {
  title?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("grid gap-3", className)}>
      {(title || actions) && (
        <div className="flex items-end justify-between gap-4">
          <div className="grid gap-0.5">
            {title && <h3 className="text-base font-semibold text-fg">{title}</h3>}
            {description && <p className="text-sm text-fgMuted max-w-[62ch]">{description}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/** A raised container. Used for groups of controls, not for every paragraph. */
export function Panel({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("rounded-lg border border-line bg-surface shadow-raise", className)} {...props} />;
}

/** Page heading for a screen: one title, one sentence, actions on the right. */
export function PageHeader({
  title, description, actions,
}: { title: React.ReactNode; description?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="grid gap-1 min-w-0">
        <h1 className="text-2xl font-semibold text-fg">{title}</h1>
        {description && <p className="text-sm text-fgMuted max-w-[64ch]">{description}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  );
}

/** Nothing here yet — and what to do about it. */
export function EmptyState({
  icon: Icon, title, children, action, className,
}: {
  icon?: React.ElementType;
  title: React.ReactNode;
  children?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn(
      "grid justify-items-center gap-3 rounded-lg border border-dashed border-border px-6 py-12 text-center",
      className,
    )}>
      {Icon && (
        <span className="grid h-10 w-10 place-items-center rounded-full bg-elevated text-fgMuted">
          <Icon className="h-[18px] w-[18px]" aria-hidden />
        </span>
      )}
      <div className="grid gap-1">
        <p className="text-sm font-semibold text-fg">{title}</p>
        {children && <p className="text-sm text-fgMuted max-w-[46ch]">{children}</p>}
      </div>
      {action}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "rounded bg-[linear-gradient(90deg,hsl(var(--elevated))_0%,hsl(var(--border)/0.7)_50%,hsl(var(--elevated))_100%)]",
        "bg-[length:200%_100%] animate-shimmer",
        className,
      )}
    />
  );
}

export function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-border bg-elevated px-1 font-ui text-2xs text-fgMuted">
      {children}
    </kbd>
  );
}

const TONE_DOT: Record<Tone, string> = {
  ok:    "bg-success",
  warn:  "bg-warn",
  fault: "bg-danger",
  idle:  "bg-fgSubtle/70",
};

/**
 * A status mark that never relies on colour alone: the shape changes with the
 * tone (filled dot, ring, square, hollow), and it always sits beside words.
 */
export function StatusMark({ tone, pulse, className }: { tone: Tone; pulse?: boolean; className?: string }) {
  if (tone === "fault") {
    return <span aria-hidden className={cn("inline-block h-2 w-2 rotate-45 rounded-[1px]", TONE_DOT[tone], pulse && "rec-pulse", className)} />;
  }
  if (tone === "warn") {
    return <span aria-hidden className={cn("inline-block h-2 w-2 rounded-full border-2 border-warn", pulse && "rec-pulse", className)} />;
  }
  if (tone === "idle") {
    return <span aria-hidden className={cn("inline-block h-2 w-2 rounded-full border border-fgSubtle", className)} />;
  }
  return <span aria-hidden className={cn("inline-block h-2 w-2 rounded-full", TONE_DOT[tone], pulse && "rec-pulse", className)} />;
}

/** Inline notice: info, warning or fault, with an icon and words. */
export function Notice({
  tone = "info", icon: Icon, title, children, action, className,
}: {
  tone?: "info" | "warn" | "fault" | "ok";
  icon?: React.ElementType;
  title?: React.ReactNode;
  children?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  const tones = {
    info:  "border-line bg-elevated/60 text-fg [&_.notice-icon]:text-info",
    warn:  "border-warn/30 bg-warn/8 text-fg [&_.notice-icon]:text-warn",
    fault: "border-danger/35 bg-danger/8 text-fg [&_.notice-icon]:text-danger",
    ok:    "border-success/30 bg-success/8 text-fg [&_.notice-icon]:text-success",
  } as const;
  return (
    <div role={tone === "fault" ? "alert" : "status"} className={cn("flex items-start gap-3 rounded-lg border px-3.5 py-3", tones[tone], className)}>
      {Icon && <Icon className="notice-icon mt-0.5 h-4 w-4 shrink-0" aria-hidden />}
      <div className="grid min-w-0 flex-1 gap-0.5">
        {title && <p className="text-sm font-semibold">{title}</p>}
        {children && <div className="text-sm text-fgMuted">{children}</div>}
      </div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  );
}

/** A file path that wraps after a separator rather than mid-name. */
export function BreakablePath({ path }: { path: string }) {
  const parts = path.split(/([\\/])/);
  return <>{parts.map((p, i) => <React.Fragment key={i}>{p}{(p === "/" || p === "\\") && <wbr />}</React.Fragment>)}</>;
}
