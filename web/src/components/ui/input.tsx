import * as React from "react";
import { cn } from "@/lib/utils";

export const inputClass = [
  "flex h-9 w-full rounded-md border border-border bg-sunken/60 px-3 text-sm text-fg",
  "placeholder:text-fgSubtle",
  "transition-[border-color,box-shadow,background-color] duration-fast ease-out",
  "hover:border-muted/70",
  "focus-visible:outline-none focus-visible:border-accent/70 focus-visible:shadow-[0_0_0_3px_hsl(var(--accent)/0.18)]",
  "disabled:opacity-55 disabled:cursor-not-allowed",
  "aria-[invalid=true]:border-danger/70 aria-[invalid=true]:focus-visible:shadow-[0_0_0_3px_hsl(var(--danger)/0.18)]",
].join(" ");

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input ref={ref} className={cn(inputClass, className)} {...props} />
  ),
);
Input.displayName = "Input";

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, children, ...props }, ref) => (
    <select ref={ref} className={cn(inputClass, "select-native cursor-pointer", className)} {...props}>
      {children}
    </select>
  ),
);
Select.displayName = "Select";
