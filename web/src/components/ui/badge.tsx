import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded px-1.5 h-5 text-2xs font-medium whitespace-nowrap tabular",
  {
    variants: {
      variant: {
        default: "bg-elevated text-fgMuted border border-line",
        accent:  "bg-accent/14 text-accentInk",
        success: "bg-success/12 text-success",
        warn:    "bg-warn/14 text-warn",
        danger:  "bg-danger/12 text-danger",
        outline: "border border-border text-fgMuted",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant, className }))} {...props} />;
}
