import { useEffect, useMemo, useState } from "react";
import { api } from "@/api";
import { useStore } from "@/store";
import { buildOverlayUrl, buildProfileUrl } from "@/settings";
import type { ProfileEntry } from "@/types";
import { copyText } from "@/desktop";
import { engineOrigin } from "@/engine-origin";
import { useShell } from "@/shell/app-state";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { Check, Copy } from "lucide-react";
import { cn } from "@/lib/utils";
import { offOverlayPort } from "@/port";
import { PortWarning } from "@/components/PortWarning";

const LAYOUT = "__layout__";

/**
 * The URL vMix's browser input loads, with Copy.
 *
 * A profile URL (`?overlay=1&profile=hall`) is offered first: it is short, and
 * the look can be changed later from the desk without anyone re-saving the
 * vMix preset. The long form carries this page's current layout in the URL
 * itself. Both are ADR 0002's vocabulary, unchanged.
 */
export function OverlayUrlCard({
  compact, initialProfile, onCopied, className,
}: {
  compact?: boolean;
  initialProfile?: string;
  onCopied?: (url: string) => void;
  className?: string;
}) {
  const settings = useStore((s) => s.settings);
  const [profiles, setProfiles] = useState<ProfileEntry[] | null>(null);
  const [defaultName, setDefaultName] = useState<string | null>(null);
  const [choice, setChoice] = useState<string>(initialProfile ?? "");
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);

  useEffect(() => {
    api.listProfiles()
      .then((r) => {
        setProfiles(Array.isArray(r.profiles) ? r.profiles : []);
        setDefaultName(typeof r.default === "string" ? r.default : null);
      })
      .catch(() => setProfiles([]));
  }, []);

  useEffect(() => {
    if (choice || profiles === null) return;
    const names = profiles.map((p) => p.name);
    setChoice(defaultName && names.includes(defaultName) ? defaultName
      : names.includes("hall") ? "hall" : names[0] ?? LAYOUT);
  }, [profiles, choice, defaultName]);

  useEffect(() => {
    if (initialProfile) setChoice(initialProfile);
  }, [initialProfile]);

  // The engine's origin, which differs from this page's under `pnpm dev`.
  const port = useShell((s) => s.info?.port ?? null);
  const base = engineOrigin(window.location, port);
  const offPort = offOverlayPort(port);
  const url = useMemo(
    () => (choice && choice !== LAYOUT ? buildProfileUrl(choice, base) : buildOverlayUrl(settings, base)),
    [choice, settings, base],
  );

  const copy = async () => {
    const ok = await copyText(url);
    if (ok) {
      setCopied(true);
      setManual(false);
      toast("Overlay URL copied");
      onCopied?.(url);
      setTimeout(() => setCopied(false), 1600);
    } else {
      setManual(true);
    }
  };

  return (
    <div className={cn("grid gap-2", className)}>
      <div className="flex items-center gap-2">
        <Select
          aria-label="Which overlay"
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
          className={cn(compact ? "h-8 text-xs" : "", "min-w-0 flex-1")}
        >
          {(profiles ?? []).map((p) => (
            <option key={p.name} value={p.name}>
              Profile: {p.name}{p.source === "modified" ? " (modified)" : ""}{p.name === defaultName ? " · hall default" : ""}
            </option>
          ))}
          <option value={LAYOUT}>This page's current layout</option>
        </Select>
        <Button variant={copied ? "success" : "secondary"} size={compact ? "sm" : "default"} onClick={copy}>
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      {manual ? (
        <input
          readOnly
          autoFocus data-autofocus
          value={url}
          onFocus={(e) => e.currentTarget.select()}
          className="h-8 w-full rounded-md border border-border bg-sunken px-2.5 font-mono text-[11.5px] text-fg"
          aria-label="Overlay URL, selected for copying"
        />
      ) : (
        <p className="truncate rounded-md bg-sunken/70 px-2.5 py-1.5 font-mono text-[11.5px] text-fgMuted" title={url}>
          {url}
        </p>
      )}
      {manual && <p className="text-2xs text-fgMuted">This browser would not copy. The URL is selected: press Ctrl+C or Cmd+C.</p>}
      {choice && choice === defaultName && (
        <p className="text-2xs text-fgSubtle">
          This is the hall default, so the plain overlay URL (<span className="font-mono">/?overlay=1</span>) shows it too.
        </p>
      )}
      {offPort !== null && <PortWarning port={offPort} className={compact ? "px-3 py-2.5" : undefined} />}
    </div>
  );
}
