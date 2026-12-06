import * as React from "react";
import { cn } from "@/lib/utils";
import { DESKTOP, INSETS } from "@/shell/window-chrome";

/**
 * One screen of the operator page: a header that doubles as the window's drag
 * strip on the desktop, then the content.
 */
export function Screen({
  title, description, actions, children, className, bodyClassName, scroll = true, maxWidth = "max-w-[1120px]",
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  scroll?: boolean;
  maxWidth?: string;
}) {
  return (
    <div className={cn("flex h-full min-h-0 flex-col", className)}>
      {/* Windows' caption buttons cover the top 40px at the right. The actions
          sit at the header's foot, so a few px more at the top keeps them clear
          without pushing the header off the content's centre line. */}
      <header className={cn("shrink-0 px-8 pb-5", INSETS.right > 0 ? "pt-5" : "pt-3", DESKTOP && "drag-region")}>
        <div className={cn("mx-auto flex min-h-9 flex-wrap items-end justify-between gap-x-6 gap-y-2", maxWidth)}>
          <div className="grid min-w-0 gap-0.5 pt-6">
            <h1 className="text-xl font-semibold text-fg">{title}</h1>
            {description && <p className="max-w-[68ch] text-sm text-fgMuted">{description}</p>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
      </header>
      <div className={cn("min-h-0 flex-1 px-8 pb-8", scroll ? "overflow-y-auto" : "overflow-hidden", bodyClassName)}>
        {/* A scrolling body grows with its content, so the bottom padding
            lands below the last control rather than under the overflow. */}
        <div className={cn("mx-auto", scroll ? "min-h-full" : "h-full", maxWidth)}>{children}</div>
      </div>
    </div>
  );
}
