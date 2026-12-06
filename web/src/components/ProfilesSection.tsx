import { useCallback, useEffect, useState } from "react";
import { engineOrigin } from "@/engine-origin";
import { useShell } from "@/shell/app-state";
import { useStore } from "@/store";
import { api, apiErrorMessage } from "@/api";
import { copyText } from "@/desktop";
import type { ProfileEntry, OverlayStatusSurface } from "@/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  applyProfile, profileSettings, buildProfileUrl, isValidProfileName,
} from "@/settings";
import { Copy, Check, AlertTriangle, RotateCcw, Trash2, Download, Save } from "lucide-react";

// Caption profiles — named display settings stored on the server, so a vMix
// browser input can hold `/?overlay=1&profile=hall` instead of a long URL.
//
// ⚠️ Saving a profile does NOT change the hall screen. The overlay reads its
// profile once, when the page loads; it picks up a change the next time vMix
// reloads the input. Said in the UI, because "I saved it and nothing moved"
// is otherwise a fault report.
//
// Every refusal is shown inline next to what caused it. No alert(), no
// confirm(): a modal dialog on the operator's machine mid-katha steals focus
// from whatever they were actually doing.

const STATUS_POLL_MS = 10000;

const SOURCE_LABEL: Record<ProfileEntry["source"], string> = {
  builtin:  "built-in",
  saved:    "saved",
  modified: "modified",
};
const SOURCE_VARIANT: Record<ProfileEntry["source"], "default" | "success" | "warn" | "outline"> = {
  builtin:  "outline",
  saved:    "default",
  modified: "warn",
};

type Pending =
  | { kind: "overwrite"; name: string; source: ProfileEntry["source"] }
  | { kind: "delete"; name: string; source: ProfileEntry["source"] }
  | null;

export function ProfilesSection({ active }: { active: boolean }) {
  const s       = useStore((st) => st.settings);
  const update  = useStore((st) => st.updateSettings);
  const commit  = useStore((st) => st.commitSettings);

  const [profiles, setProfiles]   = useState<ProfileEntry[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [warnings, setWarnings]   = useState<string[]>([]);
  const [surfaces, setSurfaces]   = useState<OverlayStatusSurface[]>([]);
  const [name, setName]           = useState("");
  const [pending, setPending]     = useState<Pending>(null);
  const [busy, setBusy]           = useState(false);
  // One message line, tied to the profile it is about ("" = the save form).
  const [note, setNote] = useState<{ about: string; text: string; error: boolean } | null>(null);
  const [copied, setCopied]       = useState<string | null>(null);
  // Shown when the clipboard refuses — the URL itself, selectable.
  const [manualUrl, setManualUrl] = useState<{ name: string; url: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const r = await api.listProfiles();
      setProfiles(Array.isArray(r.profiles) ? r.profiles : []);
      setListError(null);
    } catch (e) {
      setListError(apiErrorMessage(e));
    }
  }, []);

  // The list once per opening; the warnings on a timer while open. Status
  // failures are silent — this is a convenience view, and the status
  // endpoint being unreachable is reported elsewhere far more loudly.
  useEffect(() => {
    if (!active) return;
    refresh();
    let cancelled = false;
    const poll = () => {
      api.overlayStatus()
        .then((st) => {
          if (cancelled) return;
          setWarnings(Array.isArray(st.profile_warnings)
            ? st.profile_warnings.filter((w) => typeof w === "string") : []);
          setSurfaces(Array.isArray(st.surfaces) ? st.surfaces : []);
        })
        .catch(() => { /* silent by design */ });
    };
    poll();
    const iv = window.setInterval(poll, STATUS_POLL_MS);
    return () => { cancelled = true; window.clearInterval(iv); };
  }, [active, refresh]);

  const trimmed   = name.trim();
  const nameValid = isValidProfileName(trimmed);
  const existing  = profiles?.find((p) => p.name === trimmed) ?? null;

  const doSave = async (target: string) => {
    setBusy(true);
    setNote(null);
    try {
      await api.saveProfile(target, profileSettings(s) as Record<string, unknown>);
      setNote({ about: "", text: `Saved "${target}". An overlay using it picks this up when it next reloads.`, error: false });
      setName("");
      await refresh();
    } catch (e) {
      setNote({ about: "", text: apiErrorMessage(e), error: true });
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  const onSave = () => {
    if (!nameValid) return;
    if (existing) {
      setPending({ kind: "overwrite", name: trimmed, source: existing.source });
      return;
    }
    doSave(trimmed);
  };

  const onLoad = (p: ProfileEntry) => {
    // Applied through the same allowlist and clamps the overlay uses, so the
    // preview shows exactly what an overlay loading this profile would.
    const next = applyProfile(s, p.settings);
    update(profileSettings(next));
    commit();
    setNote({ about: p.name, text: `Loaded "${p.name}" into the preview.`, error: false });
  };

  const doDelete = async (p: { name: string }) => {
    setBusy(true);
    setNote(null);
    try {
      const r = await api.deleteProfile(p.name);
      setNote({
        about: r.reverted_to_builtin ? p.name : "",
        text: r.reverted_to_builtin
          ? `"${p.name}" reverted to its built-in settings.`
          : `Deleted "${p.name}".`,
        error: false,
      });
      await refresh();
    } catch (e) {
      setNote({ about: p.name, text: apiErrorMessage(e), error: true });
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  const onCopy = async (profileName: string) => {
    const url = buildProfileUrl(profileName, engineOrigin(window.location, useShell.getState().info?.port));
    setManualUrl(null);
    if (await copyText(url)) {
      setCopied(profileName);
      setTimeout(() => setCopied((c) => (c === profileName ? null : c)), 1500);
    } else {
      setManualUrl({ name: profileName, url });
    }
  };

  // Live, non-stale surfaces that loaded each profile.
  const inUse = (profileName: string) =>
    surfaces.filter((x) => !x.stale && x.profile && x.profile.name === profileName).length;

  return (
    <section>
      <h2 className="text-sm font-semibold text-fg mb-1">Caption profiles</h2>
      <p className="text-xs text-fgMuted mb-3 leading-relaxed">
        A short overlay URL (<span className="font-mono">?profile=name</span>) that loads a saved
        layout. The overlay reads it when it loads — after saving, reload the vMix input to see it.
        Anything also given in the URL itself still wins.
      </p>

      {warnings.length > 0 && (
        <div className="mb-3 rounded-md border border-warn/40 bg-warn/10 p-2 space-y-1">
          {warnings.map((w, i) => (
            <p key={i} className="flex items-start gap-1.5 text-xs text-warn">
              <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" /> <span>{w}</span>
            </p>
          ))}
        </div>
      )}

      {listError && (
        <p className="mb-2 text-xs text-danger">Could not load profiles: {listError}</p>
      )}
      {profiles && profiles.length === 0 && !listError && (
        <p className="mb-2 text-xs text-fgMuted">No profiles yet.</p>
      )}

      {profiles && profiles.length > 0 && (
        <ul className="mb-3 divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
          {profiles.map((p) => {
            const n = inUse(p.name);
            const confirmingDelete = pending?.kind === "delete" && pending.name === p.name;
            return (
              <li key={p.name} className="px-2.5 py-2">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-sm truncate" title={p.name}>{p.name}</span>
                  <Badge variant={SOURCE_VARIANT[p.source] ?? "default"}>
                    {SOURCE_LABEL[p.source] ?? p.source}
                  </Badge>
                  {n > 0 && (
                    <span className="text-[10px] text-fgMuted whitespace-nowrap"
                      title="Caption surfaces that loaded this profile and reported in the last few seconds">
                      on {n} surface{n === 1 ? "" : "s"}
                    </span>
                  )}
                  <span className="flex-1" />
                  <Button size="icon" variant="ghost" className="h-7 w-7" title="Load into the preview"
                    disabled={busy} onClick={() => onLoad(p)}>
                    <Download className="h-3.5 w-3.5" />
                  </Button>
                  <Button size="icon" variant="ghost" className="h-7 w-7" title="Copy short overlay URL"
                    onClick={() => onCopy(p.name)}>
                    {copied === p.name
                      ? <Check className="h-3.5 w-3.5 text-success" />
                      : <Copy className="h-3.5 w-3.5" />}
                  </Button>
                  <Button size="icon" variant="ghost" className="h-7 w-7"
                    title={p.source === "builtin" ? "Built-in profiles cannot be deleted"
                         : p.source === "modified" ? "Revert to built-in" : "Delete"}
                    disabled={busy || p.source === "builtin"}
                    onClick={() => setPending({ kind: "delete", name: p.name, source: p.source })}>
                    {p.source === "modified"
                      ? <RotateCcw className="h-3.5 w-3.5" />
                      : <Trash2 className="h-3.5 w-3.5" />}
                  </Button>
                </div>

                {confirmingDelete && (
                  <div className="mt-1.5 flex items-center gap-2 text-xs">
                    <span className="flex-1 text-fgMuted">
                      {p.source === "modified"
                        ? `Revert "${p.name}" to its built-in settings?`
                        : `Delete "${p.name}"? An overlay still using it falls back to defaults.`}
                    </span>
                    <Button size="sm" variant="dangerSolid" className="h-7" disabled={busy}
                      onClick={() => doDelete(p)}>
                      {p.source === "modified" ? "Revert" : "Delete"}
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7" onClick={() => setPending(null)}>
                      Cancel
                    </Button>
                  </div>
                )}

                {manualUrl?.name === p.name && (
                  <Input readOnly value={manualUrl.url} className="h-8 mt-1.5 font-mono text-xs"
                    onFocus={(e) => e.currentTarget.select()} autoFocus />
                )}
                {note && note.about === p.name && (
                  <p className={note.error ? "mt-1 text-xs text-danger" : "mt-1 text-xs text-fgMuted"}>
                    {note.text}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex items-center gap-2">
        <Input
          value={name}
          placeholder="profile name, e.g. hall"
          onChange={(e) => { setName(e.target.value.toLowerCase()); setPending(null); setNote(null); }}
          onKeyDown={(e) => { if (e.key === "Enter") onSave(); }}
          className="h-8 font-mono text-xs"
          aria-invalid={trimmed !== "" && !nameValid}
        />
        <Button size="sm" variant="secondary" disabled={busy || !nameValid} onClick={onSave}
          title="Save the current layout, font, panel and timing as a profile">
          <Save className="h-3.5 w-3.5" /> Save
        </Button>
      </div>
      {trimmed !== "" && !nameValid && (
        <p className="mt-1 text-xs text-warn">
          Lower-case letters, digits and hyphens; up to 32; must not start with a hyphen.
        </p>
      )}

      {pending?.kind === "overwrite" && (
        <div className="mt-2 flex items-center gap-2 text-xs">
          <span className="flex-1 text-fgMuted">
            {pending.source === "builtin"
              ? `"${pending.name}" is built in. Save over it? It will show as modified; reverting restores it.`
              : `Overwrite "${pending.name}"? An overlay using it changes on its next reload.`}
          </span>
          <Button size="sm" variant="dangerSolid" className="h-7" disabled={busy}
            onClick={() => doSave(pending.name)}>
            Overwrite
          </Button>
          <Button size="sm" variant="ghost" className="h-7" onClick={() => setPending(null)}>
            Cancel
          </Button>
        </div>
      )}

      {note && note.about === "" && (
        <p className={note.error ? "mt-1 text-xs text-danger" : "mt-1 text-xs text-fgMuted"}>
          {note.text}
        </p>
      )}
    </section>
  );
}
