import { useCallback, useEffect, useMemo, useState } from "react";
import { useStore } from "@/store";
import { api, apiErrorMessage, singleFlight } from "@/api";
import { copyText } from "@/desktop";
import { engineOrigin } from "@/engine-origin";
import { useShell } from "@/shell/app-state";
import type { OverlayStatusSurface, ProfileEntry } from "@/types";
import { buildProfileUrl, isValidProfileName, profileSettings } from "@/settings";
import { describeKeys, effectiveProfile, slugifyProfileName, unsavedKeys } from "@/profile-editor";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/misc";
import { toast } from "@/components/ui/toast";
import { ConfirmDialog } from "@/components/ui/confirm";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Menu, MenuCheckItem, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger,
} from "@/components/ui/menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Check, ChevronDown, Copy, Layers, MoreHorizontal, Pencil, Plus, Radio, RotateCcw, Save, Star, Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";

// The document bar of the Appearance page: WHICH profile is on the stage, and
// whether what is on the stage is what is saved.
//
// The page always edits one profile. Edits are a working copy until Save;
// nothing reaches the hall until then, and even then a running overlay keeps
// its look until it reloads, unless someone presses Apply now. That is a
// separate, deliberate button because it changes the hall screen mid-line.
//
// It says "overlays", never "on air": the server sees overlay pages that are
// open, not which mixer output carries them (CONTEXT.md, "on air").
//
// Every question is asked in the page's own dialog or popover, never with the
// browser's confirm(), which would freeze the operator's machine mid-katha.

const STATUS_POLL_MS = 5000;

const SOURCE_LABEL: Record<ProfileEntry["source"], string> = {
  builtin: "Built-in",
  modified: "Modified",
  saved: "",
};

type DialogState =
  | { kind: "save-as" }
  | { kind: "rename" }
  | { kind: "switch"; to: ProfileEntry }
  | { kind: "remove" }
  | null;

export function ProfileBar() {
  const settings     = useStore((s) => s.settings);
  const editing      = useStore((s) => s.editingProfile);
  const baseline     = useStore((s) => s.profileBaseline);
  const openProfile  = useStore((s) => s.openProfile);
  const markSaved    = useStore((s) => s.markProfileSaved);

  const [profiles, setProfiles]       = useState<ProfileEntry[] | null>(null);
  const [defaultName, setDefaultName] = useState<string | null>(null);
  const [listError, setListError]     = useState<string | null>(null);
  const [surfaces, setSurfaces]       = useState<OverlayStatusSurface[]>([]);
  const [busy, setBusy]               = useState(false);
  const [dialog, setDialog]           = useState<DialogState>(null);
  const [applyOpen, setApplyOpen]     = useState(false);
  // Saved since the last Apply now: the overlays on it still show the
  // version they loaded, and the bar says so rather than reading "Saved".
  const [savedSinceApply, setSavedSinceApply] = useState(false);

  const refresh = useCallback(async (): Promise<ProfileEntry[] | null> => {
    try {
      const r = await api.listProfiles();
      const list = Array.isArray(r.profiles) ? r.profiles : [];
      setProfiles(list);
      setDefaultName(typeof r.default === "string" ? r.default : null);
      setListError(null);
      return list;
    } catch (e) {
      setListError(apiErrorMessage(e));
      return null;
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  // Open a profile once the list is in. The working copy is KEPT, never
  // replaced: whatever was on the stage last time is still there, and shows
  // as unsaved changes if it differs. Nothing the operator made is thrown away
  // by opening the page.
  useEffect(() => {
    if (!profiles || profiles.length === 0) return;
    const current = editing ? profiles.find((p) => p.name === editing) : undefined;
    const pick = current
      ?? profiles.find((p) => p.name === defaultName)
      ?? profiles.find((p) => p.name === "hall")
      ?? profiles[0];
    // The first time the page is used, a stage nobody has touched (still the
    // standard layout) simply shows the profile: there is nothing of the
    // operator's to keep, and "Unsaved changes" on a fresh install is noise.
    const untouched = editing === null
      && unsavedKeys(useStore.getState().settings, effectiveProfile({})).length === 0;
    openProfile(pick.name, pick.settings, untouched ? "load" : "keep");
    // Only when the list changes: `editing` is what this sets.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profiles]);

  // Which overlays are showing what. Silent on failure: the status board is a
  // convenience here, and the server being gone is said far louder elsewhere.
  useEffect(() => {
    let cancelled = false;
    const fetchStatus = singleFlight(() => api.overlayStatus());
    const poll = () => {
      fetchStatus()
        .then((st) => { if (st && !cancelled) setSurfaces(Array.isArray(st.surfaces) ? st.surfaces : []); })
        .catch(() => { /* silent by design */ });
    };
    poll();
    const iv = window.setInterval(poll, STATUS_POLL_MS);
    return () => { cancelled = true; window.clearInterval(iv); };
  }, []);

  const entry     = profiles?.find((p) => p.name === editing) ?? null;
  const isDefault = !!editing && editing === defaultName;
  const dirtyKeys = useMemo(() => unsavedKeys(settings, baseline), [settings, baseline]);
  const dirty     = dirtyKeys.length > 0;

  const liveOverlays = surfaces.filter((s) => !s.stale && s.surface.startsWith("overlay-"));
  const showing = (name: string) => liveOverlays.filter((s) => s.profile?.name === name).length;
  // What an Apply would change: those on it, and for the default, those on no profile.
  const applyReach = editing
    ? liveOverlays.filter((s) => s.profile?.name === editing || (isDefault && !s.profile)).length
    : 0;

  // ── Actions ─────────────────────────────────────────────────────────────

  const save = useCallback(async (): Promise<boolean> => {
    if (!editing) return false;
    setBusy(true);
    try {
      const saved = await api.saveProfile(editing, profileSettings(useStore.getState().settings) as Record<string, unknown>);
      markSaved(editing, saved.settings);
      setSavedSinceApply(true);
      await refresh();
      toast(saved.source === "modified" && entry?.source === "builtin"
        ? `Saved “${editing}”. The built-in is kept: Revert in the ⋯ menu brings it back.`
        : `Saved “${editing}”`);
      return true;
    } catch (e) {
      toast(`Not saved: ${apiErrorMessage(e)}`, "fault");
      return false;
    } finally {
      setBusy(false);
    }
  }, [editing, entry, markSaved, refresh]);

  // Ctrl+S / Cmd+S saves, as everywhere else.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (dirty && !busy) save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dirty, busy, save]);

  const discard = () => {
    if (!entry) return;
    openProfile(entry.name, entry.settings, "load");
  };

  const switchTo = (p: ProfileEntry) => {
    if (p.name === editing) return;
    if (dirty) { setDialog({ kind: "switch", to: p }); return; }
    openProfile(p.name, p.settings, "load");
  };

  const saveAs = async (name: string) => {
    const saved = await api.saveProfile(name, profileSettings(useStore.getState().settings) as Record<string, unknown>);
    markSaved(name, saved.settings);
    setSavedSinceApply(false);
    await refresh();
    toast(`Saved as “${name}”`);
  };

  const rename = async (to: string) => {
    if (!entry || !editing) return;
    const from = editing;
    // The SAVED settings move; unsaved edits stay unsaved, on the new name.
    const saved = await api.saveProfile(to, entry.settings);
    if (defaultName === from) await api.setDefaultProfile(to);
    await api.deleteProfile(from);
    openProfile(to, saved.settings, "keep");
    await refresh();
    toast(`Renamed “${from}” to “${to}”`);
  };

  const toggleDefault = async () => {
    if (!editing) return;
    try {
      await api.setDefaultProfile(isDefault ? null : editing);
      await refresh();
      toast(isDefault
        ? "No hall default. The plain overlay URL goes back to its stored layout on its next load."
        : `“${editing}” is the hall default. The plain overlay URL shows it from its next load, or now with Apply now.`,
        "info");
    } catch (e) {
      toast(apiErrorMessage(e), "fault");
    }
  };

  const remove = async () => {
    if (!entry) return;
    const name = entry.name;
    const r = await api.deleteProfile(name);
    const list = await refresh();
    if (r.reverted_to_builtin) {
      const builtin = list?.find((p) => p.name === name);
      if (builtin) openProfile(name, builtin.settings, "load");
      toast(`“${name}” is back to its built-in settings`);
      return;
    }
    const next = list?.find((p) => p.name === (r.cleared_default ? "hall" : defaultName))
      ?? list?.find((p) => p.name === "hall") ?? list?.[0];
    if (next) openProfile(next.name, next.settings, "load");
    toast(r.cleared_default
      ? `Deleted “${name}”. There is no hall default now.`
      : `Deleted “${name}”`);
  };

  const copyUrl = async () => {
    if (!editing) return;
    const url = buildProfileUrl(editing, engineOrigin(window.location, useShell.getState().info?.port));
    if (await copyText(url)) toast("Overlay URL copied");
    else toast(url, "info");
  };

  const applyNow = async () => {
    if (!editing) return;
    setBusy(true);
    try {
      if (dirty) {
        const saved = await api.saveProfile(editing, profileSettings(useStore.getState().settings) as Record<string, unknown>);
        markSaved(editing, saved.settings);
      }
      const r = await api.applyProfile(editing);
      setSavedSinceApply(false);
      await refresh();
      toast(r.surfaces > 0
        ? `Applied: ${r.surfaces === 1 ? "1 overlay now shows" : `${r.surfaces} overlays now show`} “${editing}”`
        : `Saved. No open overlay is showing “${editing}”; it applies when one loads it.`,
        r.surfaces > 0 ? "ok" : "info");
      setApplyOpen(false);
    } catch (e) {
      toast(`Not applied: ${apiErrorMessage(e)}`, "fault");
    } finally {
      setBusy(false);
    }
  };

  // ── Render ──────────────────────────────────────────────────────────────

  if (listError && !profiles) {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm">
        <span className="flex-1 text-danger">Could not load the caption profiles: {listError}</span>
        <Button size="sm" variant="secondary" onClick={() => refresh()}>Try again</Button>
      </div>
    );
  }

  const n = editing ? showing(editing) : 0;
  const status = !editing ? null
    : dirty ? (
      <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-warn" title={`Changed: ${describeKeys(dirtyKeys)}`}>
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-hidden />
        <span className="truncate">Unsaved: {describeKeys(dirtyKeys)}</span>
      </span>
    ) : savedSinceApply && applyReach > 0 ? (
      <span className="inline-flex items-center gap-1.5 text-xs text-fgMuted">
        <Check className="h-3.5 w-3.5 text-success" aria-hidden />
        Saved. {applyReach === 1 ? "1 overlay shows" : `${applyReach} overlays show`} the earlier version until it reloads or you apply it.
      </span>
    ) : (
      <span className="inline-flex items-center gap-1.5 text-xs text-fgSubtle">
        <Check className="h-3.5 w-3.5" aria-hidden /> Saved
      </span>
    );

  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface px-2.5 py-2 shadow-raise"
      role="toolbar"
      aria-label="Caption profile"
    >
      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            className="group inline-flex h-9 min-w-0 max-w-[280px] items-center gap-2 rounded-md px-2.5 text-left transition-colors hover:bg-elevated focus-visible:outline-none focus-visible:shadow-focus data-[state=open]:bg-elevated"
            aria-label={editing ? `Profile: ${editing}. Choose another` : "Choose a profile"}
          >
            <Layers className="h-4 w-4 shrink-0 text-fgSubtle" aria-hidden />
            <span className="min-w-0 truncate font-mono text-sm font-medium text-fg">{editing ?? "…"}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fgSubtle transition-transform group-data-[state=open]:rotate-180" aria-hidden />
          </button>
        </MenuTrigger>
        <MenuContent className="w-[300px]">
          <MenuLabel>Caption profiles</MenuLabel>
          {(profiles ?? []).map((p) => {
            const on = showing(p.name);
            return (
              <MenuCheckItem
                key={p.name}
                checked={p.name === editing}
                onSelect={() => switchTo(p)}
                className="items-start"
              >
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate font-mono text-[13px]">{p.name}</span>
                    {p.name === defaultName && <Star className="h-3 w-3 shrink-0 fill-accent text-accent" aria-label="hall default" />}
                  </span>
                  <span className="text-2xs text-fgSubtle">
                    {[SOURCE_LABEL[p.source], p.name === defaultName ? "Hall default" : "",
                      on > 0 ? `In ${on} overlay${on === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ") || "Saved"}
                  </span>
                </span>
              </MenuCheckItem>
            );
          })}
          <MenuSeparator />
          <MenuItem onSelect={() => setDialog({ kind: "save-as" })}>
            <Plus className="h-4 w-4 text-fgSubtle" /> New profile from what's on the stage…
          </MenuItem>
        </MenuContent>
      </Menu>

      <div className="flex min-w-0 items-center gap-1.5">
        {entry && entry.source !== "saved" && (
          <Badge variant="outline" title={entry.source === "builtin"
            ? "Shipped with the app. Saving keeps your version; Revert brings this one back."
            : "A built-in you have saved changes to. Revert brings the built-in back."}>
            {SOURCE_LABEL[entry.source]}
          </Badge>
        )}
        {isDefault && (
          <Badge variant="accent" title="The plain overlay URL (no profile=) loads this profile.">
            <Star className="h-3 w-3 fill-current" aria-hidden /> Hall default
          </Badge>
        )}
        {n > 0 && (
          <Badge variant="success" title="Overlays on this profile that reported in the last few seconds">
            <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden /> In {n} overlay{n === 1 ? "" : "s"}
          </Badge>
        )}
      </div>

      <div className="min-w-0 flex-1">{status}</div>

      <div className="flex items-center gap-1.5">
        {dirty && (
          <Button size="sm" variant="ghost" onClick={discard} disabled={busy} title="Put the saved version back on the stage">
            Discard
          </Button>
        )}
        <Button
          size="sm"
          variant={dirty ? "primary" : "secondary"}
          onClick={() => save()}
          disabled={!dirty || busy || !editing}
          title={dirty ? "Save these changes to the profile" : "Nothing to save"}
        >
          <Save className="h-3.5 w-3.5" /> Save
          <span className="ml-0.5 hidden opacity-70 lg:inline"><Kbd>{modKey()}S</Kbd></span>
        </Button>

        <Popover open={applyOpen} onOpenChange={setApplyOpen}>
          <PopoverTrigger asChild>
            <Button size="sm" variant="secondary" disabled={!editing || busy}
              title="Change the open overlays showing this profile now, rather than on their next load">
              <Radio className="h-3.5 w-3.5" /> Apply now
            </Button>
          </PopoverTrigger>
          <PopoverContent>
            <div className="grid gap-3">
              <div className="grid gap-1">
                <h3 className="text-sm font-semibold text-fg">Change the overlays showing “{editing}” now?</h3>
                <p className="text-xs leading-relaxed text-fgMuted">
                  {applyReach > 0
                    ? <>{applyReach === 1 ? "The open overlay showing it" : `The ${applyReach} open overlays showing it`}
                        {isDefault ? " (and any on the plain overlay URL)" : ""} {applyReach === 1 ? "changes" : "change"} straight
                        away, in the middle of whatever line is up. If the video mixer has one on program, the hall sees it.</>
                    : <>No overlay showing it has reported in the last few seconds, so nothing changes now.
                        Overlays pick it up when they next load.</>}
                </p>
                {dirty && (
                  <p className="text-xs leading-relaxed text-warn">
                    Your unsaved changes ({describeKeys(dirtyKeys)}) are saved first.
                  </p>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={() => setApplyOpen(false)}>Cancel</Button>
                <Button size="sm" variant="primary" onClick={applyNow} disabled={busy}>
                  <Radio className="h-3.5 w-3.5" /> {dirty ? "Save and apply" : "Apply now"}
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>

        <Menu>
          <MenuTrigger asChild>
            <Button size="iconSm" variant="ghost" aria-label="More profile actions" disabled={!editing}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </MenuTrigger>
          <MenuContent align="end" className="w-[260px]">
            <MenuItem onSelect={() => setDialog({ kind: "save-as" })}>
              <Plus className="h-4 w-4 text-fgSubtle" /> Save as new profile…
            </MenuItem>
            <MenuItem onSelect={() => setDialog({ kind: "rename" })} disabled={entry?.source !== "saved"}>
              <Pencil className="h-4 w-4 text-fgSubtle" /> Rename…
            </MenuItem>
            <MenuSeparator />
            <MenuItem onSelect={toggleDefault}>
              <Star className={cn("h-4 w-4", isDefault ? "fill-accent text-accent" : "text-fgSubtle")} />
              {isDefault ? "Stop using as the hall default" : "Use as the hall default"}
            </MenuItem>
            <MenuItem onSelect={copyUrl}>
              <Copy className="h-4 w-4 text-fgSubtle" /> Copy this profile's overlay URL
            </MenuItem>
            <MenuSeparator />
            {entry?.source === "modified" ? (
              <MenuItem onSelect={() => setDialog({ kind: "remove" })}>
                <RotateCcw className="h-4 w-4 text-fgSubtle" /> Revert to the built-in…
              </MenuItem>
            ) : (
              <MenuItem danger onSelect={() => setDialog({ kind: "remove" })} disabled={entry?.source !== "saved"}>
                <Trash2 className="h-4 w-4" /> Delete profile…
              </MenuItem>
            )}
          </MenuContent>
        </Menu>
      </div>

      {/* ── Dialogs ── */}
      <NameDialog
        open={dialog?.kind === "save-as" || dialog?.kind === "rename"}
        mode={dialog?.kind === "rename" ? "rename" : "save-as"}
        current={editing ?? ""}
        taken={(profiles ?? []).map((p) => p.name)}
        screensOnCurrent={editing ? showing(editing) : 0}
        onClose={() => setDialog(null)}
        onSubmit={async (name) => {
          if (dialog?.kind === "rename") await rename(name);
          else await saveAs(name);
          setDialog(null);
        }}
      />

      <Dialog open={dialog?.kind === "switch"} onOpenChange={(o) => { if (!o) setDialog(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Save your changes to “{editing}”?</DialogTitle>
            <DialogDescription>
              You changed {describeKeys(dirtyKeys)}. Save them before opening “{dialog?.kind === "switch" ? dialog.to.name : ""}”, or discard them.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => {
              if (dialog?.kind === "switch") openProfile(dialog.to.name, dialog.to.settings, "load");
              setDialog(null);
            }}>Discard changes</Button>
            <Button variant="secondary" onClick={() => setDialog(null)} autoFocus data-autofocus>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={async () => {
              const to = dialog?.kind === "switch" ? dialog.to : null;
              if (await save() && to) {
                const list = await refresh();
                const fresh = list?.find((p) => p.name === to.name) ?? to;
                openProfile(fresh.name, fresh.settings, "load");
              }
              setDialog(null);
            }}>Save and open</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={dialog?.kind === "remove"}
        onOpenChange={(o) => { if (!o) setDialog(null); }}
        title={entry?.source === "modified" ? `Revert “${editing}” to the built-in?` : `Delete “${editing}”?`}
        description={removeWarning(entry, isDefault, editing ? showing(editing) : 0)}
        confirmLabel={entry?.source === "modified" ? "Revert" : "Delete"}
        onConfirm={async () => {
          try { await remove(); } catch (e) { toast(apiErrorMessage(e), "fault"); }
        }}
      />
    </div>
  );
}

function removeWarning(entry: ProfileEntry | null, isDefault: boolean, screens: number): string {
  if (!entry) return "";
  if (entry.source === "modified") {
    return "Your saved changes to it are removed and the settings it shipped with come back. "
      + (screens > 0 ? `The ${screens === 1 ? "overlay" : `${screens} overlays`} on it change on their next load.` : "");
  }
  const parts = ["This cannot be undone."];
  if (isDefault) parts.push("It is the hall default: the plain overlay URL goes back to its stored layout.");
  if (screens > 0) parts.push(`${screens === 1 ? "An overlay is" : `${screens} overlays are`} loading it by name and will show the standard layout on their next load.`);
  return parts.join(" ");
}

function NameDialog({
  open, mode, current, taken, screensOnCurrent, onClose, onSubmit,
}: {
  open: boolean;
  mode: "save-as" | "rename";
  current: string;
  taken: string[];
  screensOnCurrent: number;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setTyped(""); setError(null); } }, [open]);

  const name = slugifyProfileName(typed);
  const problem = !typed.trim() ? null
    : !isValidProfileName(name) ? "Use letters, numbers and hyphens."
    : taken.includes(name) ? `There is already a profile called “${name}”.`
    : null;

  const submit = async () => {
    if (!name || problem) return;
    setBusy(true);
    setError(null);
    try { await onSubmit(name); }
    catch (e) { setError(apiErrorMessage(e)); }
    finally { setBusy(false); }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{mode === "rename" ? `Rename “${current}”` : "Save as a new profile"}</DialogTitle>
          <DialogDescription>
            {mode === "rename"
              ? "The name is part of the overlay URL (?profile=…)."
              : "What's on the stage now becomes a new profile, and the page carries on editing it. The current profile keeps its last save."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Input
            autoFocus data-autofocus
            value={typed}
            placeholder="e.g. side screen"
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
            aria-invalid={!!problem}
            aria-label="Profile name"
          />
          <p className={cn("text-xs", problem ? "text-danger" : "text-fgSubtle")}>
            {problem ?? (name ? <>Overlay URL ends <span className="font-mono text-fgMuted">?profile={name}</span></> : "Lower case, numbers and hyphens. Spaces become hyphens.")}
          </p>
          {mode === "rename" && screensOnCurrent > 0 && (
            <p className="text-xs text-warn">
              {screensOnCurrent === 1 ? "An overlay loads" : `${screensOnCurrent} overlays load`} “{current}” by name. After renaming,
              {screensOnCurrent === 1 ? " it shows" : " they show"} the standard layout on the next load until {screensOnCurrent === 1 ? "its" : "their"} URL is changed.
            </p>
          )}
          {error && <p className="text-xs text-danger">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={submit} disabled={!name || !!problem || busy}>
            {mode === "rename" ? "Rename" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function modKey(): string {
  try {
    return /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";
  } catch {
    return "Ctrl+";
  }
}
