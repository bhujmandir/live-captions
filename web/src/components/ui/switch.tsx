import * as React from "react";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import { cn } from "@/lib/utils";

// On is the accent's neighbour in weight, not a traffic-light green: a switch
// says "this is set", not "this is healthy".
export const Switch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitive.Root
    ref={ref}
    className={cn(
      "peer inline-flex h-[20px] w-[34px] shrink-0 cursor-pointer items-center rounded-full",
      "border border-transparent transition-colors duration-base ease-out",
      "focus-visible:outline-none focus-visible:shadow-focus",
      "disabled:cursor-not-allowed disabled:opacity-45",
      "data-[state=checked]:bg-fg data-[state=unchecked]:bg-muted/70",
      className,
    )}
    {...props}
  >
    <SwitchPrimitive.Thumb
      className={cn(
        "pointer-events-none block h-[16px] w-[16px] rounded-full shadow-sm ring-0",
        "transition-transform duration-base ease-out",
        "data-[state=checked]:translate-x-[15px] data-[state=unchecked]:translate-x-[1px]",
        "data-[state=checked]:bg-bg data-[state=unchecked]:bg-fg",
      )}
    />
  </SwitchPrimitive.Root>
));
Switch.displayName = SwitchPrimitive.Root.displayName;
