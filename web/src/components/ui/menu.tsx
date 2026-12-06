import * as React from "react";
import * as M from "@radix-ui/react-dropdown-menu";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

// A dropdown menu: arrow keys, type-ahead, Escape, focus returned to the
// trigger. Never a native confirm() or a modal: a menu closes on its own.

export const Menu = M.Root;
export const MenuTrigger = M.Trigger;
export const MenuGroup = M.Group;

export const MenuContent = React.forwardRef<
  React.ElementRef<typeof M.Content>,
  React.ComponentPropsWithoutRef<typeof M.Content>
>(({ className, sideOffset = 6, align = "start", ...props }, ref) => (
  <M.Portal>
    <M.Content
      ref={ref}
      sideOffset={sideOffset}
      align={align}
      collisionPadding={12}
      className={cn(
        "app-root z-50 min-w-[220px] max-h-[min(70vh,520px)] overflow-y-auto",
        "rounded-lg border border-line bg-surface p-1 shadow-float animate-fade-in",
        "focus:outline-none",
        className,
      )}
      {...props}
    />
  </M.Portal>
));
MenuContent.displayName = "MenuContent";

const itemBase = cn(
  "relative flex cursor-default select-none items-center gap-2 rounded px-2 py-1.5 text-sm text-fg outline-none",
  "data-[highlighted]:bg-elevated data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
);

export const MenuItem = React.forwardRef<
  React.ElementRef<typeof M.Item>,
  React.ComponentPropsWithoutRef<typeof M.Item> & { danger?: boolean }
>(({ className, danger, ...props }, ref) => (
  <M.Item ref={ref} className={cn(itemBase, danger && "text-danger", className)} {...props} />
));
MenuItem.displayName = "MenuItem";

/** A checkable row with the check on the left, for "this one is selected". */
export const MenuCheckItem = React.forwardRef<
  React.ElementRef<typeof M.CheckboxItem>,
  React.ComponentPropsWithoutRef<typeof M.CheckboxItem>
>(({ className, children, ...props }, ref) => (
  <M.CheckboxItem ref={ref} className={cn(itemBase, "pl-7", className)} {...props}>
    <span className="absolute left-2 grid h-4 w-4 place-items-center">
      <M.ItemIndicator><Check className="h-3.5 w-3.5 text-accentInk" /></M.ItemIndicator>
    </span>
    {children}
  </M.CheckboxItem>
));
MenuCheckItem.displayName = "MenuCheckItem";

export function MenuLabel({ className, ...props }: React.ComponentPropsWithoutRef<typeof M.Label>) {
  return <M.Label className={cn("px-2 pb-1 pt-1.5 text-2xs font-medium uppercase tracking-wide text-fgSubtle", className)} {...props} />;
}

export function MenuSeparator({ className, ...props }: React.ComponentPropsWithoutRef<typeof M.Separator>) {
  return <M.Separator className={cn("-mx-1 my-1 h-px bg-line", className)} {...props} />;
}
