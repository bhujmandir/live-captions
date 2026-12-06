import { useStore } from "@/store";
import { useShell } from "./app-state";
import { cn } from "@/lib/utils";
import { DESKTOP, INSETS } from "./window-chrome";
import { AudioLines, Captions, ScrollText, Send, Replace, Settings2 } from "lucide-react";

type Tab = ReturnType<typeof useStore.getState>["tab"];

const MAIN: Array<{ id: Tab; label: string; icon: React.ElementType; hint: string }> = [
  { id: "live",       label: "Live",        icon: AudioLines, hint: "Start and watch the captions" },
  { id: "appearance", label: "Appearance",  icon: Captions,   hint: "Where and how the overlay draws captions" },
  { id: "transcript", label: "Transcript",  icon: ScrollText, hint: "What was captioned, this session and before" },
  { id: "outputs",    label: "Outputs",     icon: Send,       hint: "YouTube caption feeds" },
  { id: "rules",      label: "Word rules",  icon: Replace,    hint: "Words replaced before anything is shown" },
];

export function Sidebar() {
  const tab     = useStore((s) => s.tab);
  const setTab  = useStore((s) => s.setTab);
  const appName = useStore((s) => s.appName);
  const running = useStore((s) => s.running);
  const rules   = useStore((s) => s.rules.filter((r) => r.enabled).length);
  const feeds   = useStore((s) => s.feeds.filter((f) => f.enabled).length);
  const info    = useShell((s) => s.info);
  const restart = useShell((s) => s.restartPending);

  const aside = (id: Tab): React.ReactNode => {
    if (id === "live" && running) {
      return <span className="h-1.5 w-1.5 rounded-full bg-rec rec-pulse" aria-label="capturing" />;
    }
    if (id === "outputs" && feeds > 0) return <Count n={feeds} label={`${feeds} feed${feeds === 1 ? "" : "s"} on`} />;
    if (id === "rules" && rules > 0) return <Count n={rules} label={`${rules} rule${rules === 1 ? "" : "s"} on`} />;
    return null;
  };

  const version = info?.version ?? DESKTOP?.version ?? null;

  return (
    <nav aria-label="Sections" className="flex h-full min-h-0 flex-col border-r border-line bg-sunken/60">
      {/* The window is dragged from here; on macOS the traffic lights sit in it. */}
      <div
        className={cn("h-12 shrink-0", DESKTOP && "drag-region")}
        style={{ paddingLeft: INSETS.left }}
      />
      <ul className="grid gap-0.5 px-2.5">
        {MAIN.map((it) => (
          <li key={it.id}>
            <NavButton active={tab === it.id} onClick={() => setTab(it.id)} icon={it.icon} label={it.label} hint={it.hint} aside={aside(it.id)} />
          </li>
        ))}
      </ul>
      <div className="flex-1" />
      <div className="grid gap-0.5 px-2.5 pb-2">
        <NavButton
          active={tab === "preferences"}
          onClick={() => setTab("preferences")}
          icon={Settings2}
          label="Preferences"
          hint="Keys, services, startup and updates"
          aside={restart ? <span className="h-1.5 w-1.5 rounded-full bg-warn" aria-label="restart needed" /> : null}
        />
      </div>
      <div className="border-t border-line px-4 py-3">
        <p className="truncate text-sm font-semibold text-fg" title={appName}>{appName}</p>
        <p className="text-2xs text-fgSubtle tabular">
          {version ? `Version ${version}` : "Captions server"}
        </p>
      </div>
    </nav>
  );
}

function Count({ n, label }: { n: number; label: string }) {
  return (
    <span aria-label={label} className="min-w-5 rounded bg-elevated px-1.5 text-center text-2xs font-medium text-fgMuted tabular">
      {n}
    </span>
  );
}

function NavButton({
  active, onClick, icon: Icon, label, hint, aside,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ElementType;
  label: string;
  hint: string;
  aside?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={hint}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-sm",
        "transition-[background-color,color] duration-fast ease-out",
        "focus-visible:outline-none focus-visible:shadow-focus",
        active ? "bg-elevated text-fg font-medium shadow-raise" : "text-fgMuted hover:bg-elevated/60 hover:text-fg",
      )}
    >
      <Icon className={cn("h-4 w-4 shrink-0", active ? "text-accentInk" : "text-fgSubtle group-hover:text-fgMuted")} aria-hidden />
      <span className="flex-1 truncate text-left">{label}</span>
      {aside}
    </button>
  );
}
