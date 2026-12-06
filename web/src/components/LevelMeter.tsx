import { cn } from "@/lib/utils";

/**
 * The input level, with the silence gate marked on it.
 *
 * The tick is the threshold the server's gate uses, so the operator can see
 * whether the speaker is above it: below the tick, audio is not being sent.
 */
export function LevelMeter({
  peak, threshold, active, className,
}: {
  peak: number | null;
  threshold: number;
  active: boolean;
  className?: string;
}) {
  const p = Math.max(0, Math.min(1, peak ?? 0));
  // Perceptual scale: a speaking voice sits around 5-30% of full scale, which
  // a linear bar would draw as a sliver.
  const toBar = (v: number) => Math.sqrt(Math.max(0, Math.min(1, v)));
  const width = active && peak != null ? toBar(p) * 100 : 0;
  const gate = toBar(threshold) * 100;
  const above = p >= threshold;
  const hot = p > 0.5;
  const label = !active ? "" : peak == null ? "No reading" : `${Math.round(p * 100)}%`;

  return (
    <div className={cn("grid gap-1.5", className)}>
      <div
        role="meter"
        aria-label="Input level"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={active && peak != null ? Math.round(p * 100) : undefined}
        aria-valuetext={label || "Not listening"}
        className="relative h-2 overflow-hidden rounded-full bg-sunken ring-1 ring-inset ring-line"
      >
        <div
          className={cn(
            "absolute inset-y-0 left-0 rounded-full transition-[width] duration-fast ease-out",
            hot ? "bg-warn" : above ? "bg-success" : "bg-fgSubtle/60",
          )}
          style={{ width: `${width.toFixed(1)}%` }}
        />
        <div
          aria-hidden
          className="absolute inset-y-[-1px] w-px bg-fg/50"
          style={{ left: `${gate.toFixed(1)}%` }}
          title="Silence gate"
        />
      </div>
      <div className="flex items-center justify-between text-2xs text-fgSubtle">
        <span>{!active ? "Not listening" : above ? (hot ? "Very loud" : "Above the silence gate") : "Below the silence gate"}</span>
        <span className="tabular">{label}</span>
      </div>
    </div>
  );
}
