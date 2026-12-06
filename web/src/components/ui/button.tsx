import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

// Button hierarchy, loudest first. Saffron is rare on purpose: it marks the
// single action a screen exists for (Start captions, Continue in setup).
//   primary   — the one action on the screen, in the accent.
//   default   — an affirmative action (Save, Add): neutral, inverted.
//   secondary — a neutral raised button.
//   outline   — a quiet bordered button.
//   ghost     — inline and icon actions.
//   success   — an action that turns something on.
//   danger    — destructive, tinted; dangerSolid for the confirming press.
const buttonVariants = cva(
  [
    "relative inline-flex items-center justify-center gap-2 whitespace-nowrap select-none",
    "rounded-md text-sm font-medium",
    "transition-[background-color,border-color,color,box-shadow,opacity,transform] duration-fast ease-out",
    "focus-visible:outline-none focus-visible:shadow-focus",
    "disabled:pointer-events-none disabled:opacity-45",
    "active:translate-y-px",
    "[&_svg]:shrink-0",
  ].join(" "),
  {
    variants: {
      variant: {
        primary: [
          "bg-accent text-accentFg font-semibold",
          "shadow-[inset_0_1px_0_0_hsl(0_0%_100%/0.22),0_1px_2px_0_hsl(var(--shade)/0.3)]",
          "hover:brightness-[1.06]",
        ].join(" "),
        default: [
          "bg-fg text-bg font-semibold",
          "hover:bg-fg/90",
        ].join(" "),
        secondary: [
          "bg-elevated text-fg border border-border shadow-raise",
          "hover:bg-surface hover:border-muted/70",
        ].join(" "),
        outline: [
          "border border-border bg-transparent text-fg",
          "hover:bg-elevated hover:border-muted/70",
        ].join(" "),
        ghost: "text-fgMuted hover:text-fg hover:bg-elevated",
        success: "bg-success/12 text-success border border-success/30 hover:bg-success/18",
        danger: "bg-danger/10 text-danger border border-danger/30 hover:bg-danger/16 hover:border-danger/50",
        dangerSolid: [
          "bg-danger text-white font-semibold",
          "shadow-[inset_0_1px_0_0_hsl(0_0%_100%/0.18)]",
          "hover:brightness-[1.06]",
        ].join(" "),
        link: "text-accentInk underline-offset-4 hover:underline px-0 h-auto",
      },
      size: {
        default: "h-9 px-3.5",
        sm:      "h-8 px-3 text-xs",
        xs:      "h-7 px-2.5 text-xs rounded",
        lg:      "h-11 px-5 text-base rounded-lg",
        icon:    "h-9 w-9",
        iconSm:  "h-7 w-7 rounded",
      },
    },
    defaultVariants: { variant: "secondary", size: "default" },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...(asChild ? {} : { type: type ?? "button" })}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { buttonVariants };
