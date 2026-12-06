import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { appApi, ApiError, type SettingDef, type SettingValue, type SettingsPayload } from "@/app-api";
import {
  stage, stageReset, putBody, restartKeys, fieldErrors, visibleSettings, groupSummaries, type Draft,
} from "@/settings-form";
import { SettingRow } from "@/components/SettingRow";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Segmented } from "@/components/ui/segmented";
import { Notice, Skeleton, EmptyState, BreakablePath } from "@/components/ui/misc";
import { toast } from "@/components/ui/toast";
import { useStore } from "@/store";
import { useShell } from "@/shell/app-state";
import { DESKTOP } from "@/shell/window-chrome";
import type { DesktopPrefs, UpdateStatus } from "@/desktop";
import { copyText } from "@/desktop";
import { getThemeChoice, setThemeChoice, onThemeChoice, type ThemeChoice } from "@/theme";
import { Screen } from "./Screen";
import {
  Search, RotateCcw, Loader2, AlertCircle, FolderOpen, Copy, RefreshCw, Info,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { offOverlayPort, parsePort, OVERLAY_PORT } from "@/port";
import { PortWarning } from "@/components/PortWarning";

// Preferences, generated from GET /api/settings: the server owns the list.
// The sections after the server's groups are this browser's own settings and,
// on the desktop, the shell's.

type LocalSection = "session" | "interface" | "startup" | "updates" | "about";
const LOCAL_TITLES: Record<LocalSection, string> = {
  session: "Session tuning",
  interface: "Interface",
  startup: "Startup",
  updates: "Updates",
  about: "About",
};

export default function PreferencesScreen() {
  const [payload, setPayload] = useState<SettingsPayload | null>(null);
  const [loadError, setLoadError] = useState<{ message: string; missing: boolean } | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  // A section named in the URL (the tray's `?view=settings&section=startup`),
  // taken once; an unknown name falls through to the first group.
  const [section, setSection] = useState<string | null>(() => {
    const asked = useShell.getState().prefsSection;
    if (asked) useShell.getState().setPrefsSection(null);
    return asked;
  });
  const restartPending = useShell((s) => s.restartPending);
  const setRestartPending = useShell((s) => s.setRestartPending);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    try {
      const p = await appApi.settings();
      setPayload(p);
      setLoadError(null);
      if (p.restart_pending) setRestartPending(true);
    } catch (e) {
      const err = e as ApiError;
      setLoadError({ message: err.message, missing: err.status === 404 });
    }
  }, [setRestartPending]);

  useEffect(() => { load(); }, [load]);

  const all = payload?.settings ?? [];
  const groups = payload?.groups ?? [];
  const summaries = useMemo(
    () => groupSummaries(all, groups, { showAdvanced, draft }, errors).filter((g) => g.count > 0 || g.staged > 0),
    [all, groups, showAdvanced, draft, errors],
  );
  const localSections: LocalSection[] = DESKTOP
    ? ["session", "interface", "startup", "updates", "about"]
    : ["session", "interface", "about"];

  // Default to the first group the server describes, else the first local one.
  // A section that is neither a server group nor one of ours (a stale URL,
  // or Startup in a plain browser) falls back the same way.
  const known = section !== null
    && ((localSections as string[]).includes(section) || summaries.some((g) => g.id === section) || !payload);
  const current = (known ? section : null) ?? summaries[0]?.id ?? (payload || loadError ? "session" : null);
  const isLocal = (localSections as string[]).includes(current ?? "");
  const searching = query.trim() !== "";

  const rows = useMemo(() => {
    if (!payload) return [];
    return visibleSettings(all, groups, { query, showAdvanced, group: searching ? null : current, draft }, errors);
  }, [payload, all, groups, query, showAdvanced, current, draft, errors, searching]);

  const staged = Object.keys(draft).length;
  const needsRestart = restartKeys(draft, all).length > 0;

  const onStage = (def: SettingDef, v: SettingValue) => {
    setDraft((d) => stage(d, def, v));
    if (errors[def.key]) setErrors((e) => { const n = { ...e }; delete n[def.key]; return n; });
  };
  const onReset = (def: SettingDef) => setDraft((d) => stageReset(d, def));
  const discard = () => { setDraft({}); setErrors({}); setSaveError(null); };

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const res = await appApi.saveSettings(putBody(draft, all).values);
      setPayload(res);
      setDraft({});
      setErrors({});
      if (res.restart_pending) setRestartPending(true);
      toast(res.restart_pending ? "Saved. Restart the engine to apply." : "Saved");
    } catch (e) {
      const err = e as ApiError;
      const fe = fieldErrors(err.body);
      setErrors(fe);
      const n = Object.keys(fe).length;
      setSaveError(n
        ? `${n === 1 ? "One setting needs" : `${n} settings need`} attention. Nothing was saved.`
        : `${err.message} Nothing was saved.`);
      // Show the first group with a problem, so the error is on screen.
      const first = all.find((s) => fe[s.key]);
      if (first && !searching) setSection(first.group);
    } finally {
      setSaving(false);
    }
  };

  // Leaving with unsaved edits would lose a typed key silently.
  useEffect(() => {
    if (!staged) return;
    const onBefore = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", onBefore);
    return () => window.removeEventListener("beforeunload", onBefore);
  }, [staged]);

  useEffect(() => { contentRef.current?.scrollTo({ top: 0 }); }, [current, searching]);

  const currentGroup = groups.find((g) => g.id === current) ?? summaries.find((g) => g.id === current);

  return (
    <Screen
      title="Preferences"
      description="Keys, services and how the engine behaves. Changes are staged until you save."
      scroll={false}
      maxWidth="max-w-[1120px]"
      bodyClassName="pb-0"
    >
      <div className="grid h-full min-h-0 grid-cols-[208px_minmax(0,1fr)] gap-8">
        {/* ── Section list ─────────────────────────────────── */}
        <nav aria-label="Preference sections" className="flex min-h-0 flex-col gap-4 overflow-y-auto pb-6">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fgSubtle" aria-hidden />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search settings"
              aria-label="Search settings"
              className="h-8 pl-8 text-xs"
              disabled={!payload}
            />
          </div>

          {!payload && !loadError && (
            <div className="grid gap-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-7" />)}</div>
          )}

          {summaries.length > 0 && (
            <ul className="grid gap-0.5">
              {summaries.map((g) => (
                <SectionLink key={g.id} active={!searching && current === g.id} onClick={() => { setQuery(""); setSection(g.id); }}
                  label={g.title} errors={g.errors} staged={g.staged} />
              ))}
            </ul>
          )}

          <div className="grid gap-1">
            <p className="px-2.5 text-2xs font-medium text-fgSubtle">{DESKTOP ? "This browser and computer" : "This browser"}</p>
            <ul className="grid gap-0.5">
              {localSections.map((id) => (
                <SectionLink key={id} active={!searching && current === id} onClick={() => { setQuery(""); setSection(id); }}
                  label={LOCAL_TITLES[id]} />
              ))}
            </ul>
          </div>
        </nav>

        {/* ── Content ─────────────────────────────────────── */}
        <div className="relative flex min-h-0 flex-col">
          <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto pb-28 pl-4 pr-1">
            <div className="grid gap-4">
              {restartPending && <RestartBanner onRestarted={() => { setRestartPending(false); load(); }} />}

              {loadError && (
                <Notice tone={loadError.missing ? "info" : "fault"} icon={loadError.missing ? Info : AlertCircle}
                  title={loadError.missing ? "This captions server has no app settings" : "Could not read the settings"}
                  action={!loadError.missing ? <Button size="sm" variant="secondary" onClick={load}>Try again</Button> : undefined}>
                  {loadError.missing
                    ? "It predates the settings this page edits. This browser's own settings are below; keys and services are set in the server's .env file."
                    : loadError.message}
                </Notice>
              )}

              {saveError && (
                <Notice tone="fault" icon={AlertCircle} title="Not saved">{saveError}</Notice>
              )}

              {searching ? (
                <SearchResults rows={rows} groups={groups} draft={draft} errors={errors} onStage={onStage} onReset={onReset} query={query} />
              ) : isLocal ? (
                <LocalSectionView id={current as LocalSection} />
              ) : payload ? (
                <section className="grid">
                  <div className="flex items-end justify-between gap-6 pb-1">
                    <div className="grid gap-0.5">
                      <h2 className="text-lg font-semibold text-fg">{currentGroup?.title}</h2>
                      {currentGroup && "description" in currentGroup && currentGroup.description && (
                        <p className="max-w-[64ch] text-sm text-fgMuted">{currentGroup.description}</p>
                      )}
                    </div>
                    <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-fgMuted">
                      <Switch checked={showAdvanced} onCheckedChange={setShowAdvanced} aria-label="Show advanced settings" />
                      Show advanced
                    </label>
                  </div>
                  {rows.length === 0 ? (
                    <p className="py-8 text-sm text-fgMuted">Everything here is advanced. Turn on Show advanced to see it.</p>
                  ) : rows.map((def) => (
                    <SettingRow key={def.key} def={def} draft={draft} error={errors[def.key]} onStage={onStage} onReset={onReset} />
                  ))}
                </section>
              ) : !loadError ? (
                <div className="grid gap-4 pt-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16" />)}</div>
              ) : null}
            </div>
          </div>

          {/* ── Save bar ──────────────────────────────────── */}
          {staged > 0 && (
            <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center px-4">
              <div className="pointer-events-auto flex w-full max-w-[640px] items-center gap-3 rounded-xl bg-elevated px-4 py-2.5 shadow-float animate-rise-in">
                <span aria-hidden className="h-2 w-2 rounded-full bg-accent" />
                <div className="grid min-w-0 flex-1">
                  <span className="text-sm font-medium text-fg">
                    {staged} unsaved change{staged === 1 ? "" : "s"}
                  </span>
                  {needsRestart && <span className="text-2xs text-fgMuted">Some apply only after the engine restarts.</span>}
                </div>
                <Button variant="ghost" size="sm" onClick={discard} disabled={saving}>Discard</Button>
                <Button variant="default" size="sm" onClick={save} disabled={saving}>
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
                  {saving ? "Saving" : "Save changes"}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Screen>
  );
}

function SectionLink({ active, onClick, label, errors = 0, staged = 0 }: {
  active: boolean; onClick: () => void; label: string; errors?: number; staged?: number;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        aria-current={active ? "true" : undefined}
        className={cn(
          "flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-sm transition-colors duration-fast",
          "focus-visible:outline-none focus-visible:shadow-focus",
          active ? "bg-elevated text-fg font-medium shadow-raise" : "text-fgMuted hover:bg-elevated/60 hover:text-fg",
        )}
      >
        <span className="flex-1 truncate">{label}</span>
        {errors > 0 && <AlertCircle className="h-3.5 w-3.5 text-danger" aria-label={`${errors} with errors`} />}
        {errors === 0 && staged > 0 && <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-label={`${staged} unsaved`} />}
      </button>
    </li>
  );
}

function SearchResults({ rows, groups, draft, errors, onStage, onReset, query }: {
  rows: SettingDef[];
  groups: SettingsPayload["groups"];
  draft: Draft;
  errors: Record<string, string>;
  onStage: (d: SettingDef, v: SettingValue) => void;
  onReset: (d: SettingDef) => void;
  query: string;
}) {
  if (rows.length === 0) {
    return <EmptyState icon={Search} title={`Nothing matches “${query.trim()}”`}>Search looks through every setting's name and description, including advanced ones.</EmptyState>;
  }
  const byGroup = new Map<string, SettingDef[]>();
  for (const r of rows) byGroup.set(r.group, [...(byGroup.get(r.group) ?? []), r]);
  return (
    <div className="grid gap-6">
      <p className="text-sm text-fgMuted">{rows.length} setting{rows.length === 1 ? "" : "s"} match.</p>
      {Array.from(byGroup.entries()).map(([gid, defs]) => (
        <section key={gid} className="grid">
          <h2 className="text-xs font-medium text-fgSubtle">{groups.find((g) => g.id === gid)?.title ?? gid}</h2>
          {defs.map((def) => (
            <SettingRow key={def.key} def={def} draft={draft} error={errors[def.key]} onStage={onStage} onReset={onReset} query={query} />
          ))}
        </section>
      ))}
    </div>
  );
}

/**
 * Settings changed while the engine runs take effect when it restarts. The
 * desktop shell can do that; it refuses while capturing, because a restart
 * stops the captions in the hall.
 */
function RestartBanner({ onRestarted }: { onRestarted: () => void }) {
  const running = useStore((s) => s.running);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const restart = async () => {
    if (!DESKTOP) return;
    setBusy(true);
    setRefusal(null);
    try {
      const r = await DESKTOP.restartEngine();
      if (r.ok) { toast("Engine restarting"); onRestarted(); }
      else setRefusal(r.reason || "The engine did not restart.");
    } catch (e: any) {
      setRefusal(e?.message ? String(e.message) : "The engine did not restart.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Notice
      tone="warn"
      icon={RotateCcw}
      title="Restart the engine to apply"
      action={DESKTOP ? (
        <Button variant="secondary" size="sm" onClick={restart} disabled={busy || running}
          title={running ? "Stop captions first: a restart would stop them in the hall" : undefined}>
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
          Restart engine
        </Button>
      ) : undefined}
    >
      {DESKTOP
        ? running
          ? "Saved changes take effect when the engine restarts. It will not restart while capturing, because that would stop the captions in the hall. Stop captions first."
          : "Saved changes take effect when the engine restarts. It takes a few seconds; the overlay reconnects by itself."
        : "Saved changes take effect when the captions service restarts. Restart it on the machine that runs it, at a moment when nothing is being captured."}
      {refusal && <span className="mt-1 block text-danger">{refusal}</span>}
    </Notice>
  );
}

function LocalSectionView({ id }: { id: LocalSection }) {
  if (id === "session") return <SessionTuning />;
  if (id === "interface") return <InterfacePrefs />;
  if (id === "startup") return <StartupPrefs />;
  if (id === "updates") return <UpdatePrefs />;
  return <About />;
}

function LocalHeader({ title, description }: { title: string; description: string }) {
  return (
    <div className="grid gap-0.5 pb-1">
      <h2 className="text-lg font-semibold text-fg">{title}</h2>
      <p className="max-w-[64ch] text-sm text-fgMuted">{description}</p>
    </div>
  );
}

function LocalRow({ label, help, children, htmlFor }: { label: string; help?: React.ReactNode; children: React.ReactNode; htmlFor?: string }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-6 gap-y-1 border-b border-line py-4 last:border-b-0">
      <div className="grid gap-1">
        <label htmlFor={htmlFor} className="text-sm font-medium text-fg">{label}</label>
        {help && <p className="max-w-[64ch] text-xs leading-relaxed text-fgMuted">{help}</p>}
      </div>
      <div className="justify-self-end pt-0.5">{children}</div>
    </div>
  );
}

/** The speech and gate parameters this browser sends with each Start. */
function SessionTuning() {
  const s = useStore((st) => st.settings);
  const set = useStore((st) => st.updateSettings);
  const models = useStore((st) => st.sarvamModels);
  const num = (v: string, f: (n: number) => void) => { const n = parseFloat(v); if (Number.isFinite(n)) f(n); };
  return (
    <section className="grid">
      <LocalHeader title="Session tuning"
        description="Sent by this browser with each Start, and saved here as you change them. They apply from the next Start." />
      <LocalRow label="Sarvam model" htmlFor="tune-model" help="The speech model Sarvam listens with. The list comes from the server.">
        <Select id="tune-model" value={s.sarvamModel} onChange={(e) => set({ sarvamModel: e.target.value })} className="w-[220px]">
          {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </Select>
      </LocalRow>
      <LocalRow label="High speech-detection sensitivity" help="Finalises about half a second after the speaker pauses.">
        <Switch checked={s.sarvamHighVad} onCheckedChange={(v) => set({ sarvamHighVad: v })} aria-label="High speech-detection sensitivity" />
      </LocalRow>
      <LocalRow label="Speech signals" help="Lets the desk show that speech is arriving before a line is complete.">
        <Switch checked={s.sarvamVadSignals} onCheckedChange={(v) => set({ sarvamVadSignals: v })} aria-label="Speech signals" />
      </LocalRow>
      <LocalRow label="Force a final after" htmlFor="tune-flush" help="Seconds of unbroken speech before Sarvam is asked to finalise what it has. 0 waits for a pause.">
        <div className="flex items-center gap-2">
          <Input id="tune-flush" type="number" min={0} max={30} step={0.5} value={s.sarvamForceFlushSec}
            onChange={(e) => num(e.target.value, (n) => set({ sarvamForceFlushSec: n }))} className="w-[90px] text-right tabular" />
          <span className="text-xs text-fgSubtle">s</span>
        </div>
      </LocalRow>
      <LocalRow label="Silence gate" htmlFor="tune-gate" help="Audio below this peak level is not sent, which saves credit during pauses. The Live meter marks it.">
        <div className="flex items-center gap-2">
          <Input id="tune-gate" type="number" min={0} max={100} step={0.1} value={s.silencePct}
            onChange={(e) => num(e.target.value, (n) => set({ silencePct: n }))} className="w-[90px] text-right tabular" />
          <span className="text-xs text-fgSubtle">%</span>
        </div>
      </LocalRow>
      <LocalRow label="Keep sending after speech" htmlFor="tune-hang" help="How long audio keeps flowing after the last loud moment, so word endings are not clipped.">
        <div className="flex items-center gap-2">
          <Input id="tune-hang" type="number" min={0} max={10} step={0.1} value={s.hangoverSec}
            onChange={(e) => num(e.target.value, (n) => set({ hangoverSec: n }))} className="w-[90px] text-right tabular" />
          <span className="text-xs text-fgSubtle">s</span>
        </div>
      </LocalRow>
    </section>
  );
}

function InterfacePrefs() {
  const [choice, setChoice] = useState<ThemeChoice>(getThemeChoice());
  useEffect(() => onThemeChoice(setChoice), []);
  return (
    <section className="grid">
      <LocalHeader title="Interface" description="How this page looks. The overlay is never affected." />
      <LocalRow label="Theme" help="Dark suits a dim control room. System follows this computer's setting.">
        <Segmented aria-label="Theme" size="sm" value={choice} onChange={(v) => setThemeChoice(v)}
          options={[{ value: "system", label: "System" }, { value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} />
      </LocalRow>
    </section>
  );
}

function useDesktopPrefs() {
  const [prefs, setPrefs] = useState<DesktopPrefs | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    DESKTOP?.getPrefs().then(setPrefs).catch((e) => setError(String(e?.message || e)));
  }, []);
  const update = async (p: Partial<DesktopPrefs>) => {
    if (!DESKTOP) return;
    setPrefs((cur) => (cur ? { ...cur, ...p } : cur));
    try { setPrefs(await DESKTOP.setPrefs(p)); setError(null); }
    catch (e: any) { setError(String(e?.message || e)); DESKTOP.getPrefs().then(setPrefs).catch(() => {}); }
  };
  return { prefs, error, update };
}

function StartupPrefs() {
  const { prefs, error, update } = useDesktopPrefs();
  const offPort = offOverlayPort(useShell((st) => st.info?.port));
  return (
    <section className="grid">
      <LocalHeader title="Startup" description="What this computer does when someone signs in. Applied at once." />
      {error && <Notice tone="fault" icon={AlertCircle}>{error}</Notice>}
      {offPort !== null && <PortWarning port={offPort} urlShown={false} className="mb-2" />}
      {!prefs ? <Skeleton className="h-24" /> : (
        <>
          <LocalRow label="Open at sign-in" help="Starts the app, and with it the captions server, when this computer's user signs in. The overlay in your video mixer needs the server running.">
            <Switch checked={prefs.launchAtLogin} onCheckedChange={(v) => update({ launchAtLogin: v })} aria-label="Open at sign-in" />
          </LocalRow>
          <LocalRow label="Start hidden" help="Starts in the tray, without opening this window. Closing the window never stops captions.">
            <Switch checked={prefs.startHidden} onCheckedChange={(v) => update({ startHidden: v })} aria-label="Start hidden" />
          </LocalRow>
          <LocalRow label="Run the overlay gate" help="Starts and stops captions from the video mixer's overlay button, and reloads the overlay's browser input if it never loaded, where the mixer supports it.">
            <Switch checked={prefs.runOverlayGate} onCheckedChange={(v) => update({ runOverlayGate: v })} aria-label="Run the overlay gate" />
          </LocalRow>
          <PortField saved={prefs.port} onSave={(port) => update({ port })} />
        </>
      )}
    </section>
  );
}

/**
 * The engine port. Typed into a draft and saved on Enter or leaving the field,
 * only once it is a whole number from 1024 to 65535: saving every keystroke
 * would store "8" on the way to "8766".
 */
function PortField({ saved, onSave }: { saved: number; onSave: (port: number) => void }) {
  const running = useShell((st) => st.info?.port ?? null);
  const [draft, setDraft] = useState(String(saved));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setDraft(String(saved)); setError(null); }, [saved]);
  const commit = () => {
    const r = parsePort(draft);
    if (!r.ok) { setError(r.error); return; }
    setError(null);
    if (r.port !== saved) onSave(r.port);
  };
  const pending = running !== null && saved !== running;
  return (
    <LocalRow
      label="Engine port"
      htmlFor="desk-port"
      help={
        <>
          The overlay URL saved in your video mixer has port {OVERLAY_PORT} in it. On any other port the hall overlay shows
          nothing until that URL is changed there too. Applies when the engine restarts.
          {pending && (
            <span className="mt-1 block text-warn">
              Saved as {saved}; the engine is on {running} until it restarts.
              {saved !== OVERLAY_PORT && ` The overlay URL saved in your video mixer still uses ${OVERLAY_PORT} unless you changed it.`}
            </span>
          )}
        </>
      }
    >
      <div className="grid justify-items-end gap-1">
        <Input
          id="desk-port"
          inputMode="numeric"
          value={draft}
          onChange={(e) => { setDraft(e.target.value); if (error) setError(null); }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") { setDraft(String(saved)); setError(null); }
          }}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "desk-port-error" : undefined}
          className={cn("w-[100px] text-right tabular", error && "border-danger focus-visible:border-danger")}
        />
        {error && <p id="desk-port-error" role="alert" className="text-2xs text-danger">{error}</p>}
      </div>
    </LocalRow>
  );
}

const UPDATE_WORDS: Record<UpdateStatus["state"], string> = {
  idle: "Not checked yet.",
  checking: "Checking for updates",
  available: "An update is available.",
  downloading: "Downloading the update",
  ready: "Update ready.",
  none: "This is the latest version.",
  error: "The update check failed.",
};

function UpdatePrefs() {
  const { prefs, error, update } = useDesktopPrefs();
  const running = useStore((s) => s.running);
  const [status, setStatus] = useState<UpdateStatus>({ state: "idle" });
  const [installNote, setInstallNote] = useState<string | null>(null);
  useEffect(() => DESKTOP?.onUpdateStatus(setStatus), []);

  const check = async () => {
    if (!DESKTOP) return;
    setStatus({ state: "checking" });
    try { setStatus(await DESKTOP.checkForUpdates()); }
    catch (e: any) { setStatus({ state: "error", message: String(e?.message || e) }); }
  };
  const install = async () => {
    if (!DESKTOP) return;
    const r = await DESKTOP.installUpdate();
    setInstallNote(r.ok ? "Installing. The app restarts by itself." : (r.reason || "It did not install."));
  };

  return (
    <section className="grid">
      <LocalHeader title="Updates" description="New versions come from the project's releases. An update is never installed while captions are capturing." />
      {error && <Notice tone="fault" icon={AlertCircle}>{error}</Notice>}
      {!prefs ? <Skeleton className="h-24" /> : (
        <>
          <LocalRow label="Channel" help="Beta gets new versions first, before they have run at a katha.">
            <Segmented aria-label="Update channel" size="sm" value={prefs.updateChannel}
              onChange={(v) => update({ updateChannel: v })}
              options={[{ value: "stable", label: "Stable" }, { value: "beta", label: "Beta" }]} />
          </LocalRow>
          <LocalRow label="Check automatically" help="At launch and every six hours.">
            <Switch checked={prefs.autoCheckUpdates} onCheckedChange={(v) => update({ autoCheckUpdates: v })} aria-label="Check automatically" />
          </LocalRow>
          <LocalRow
            label="Status"
            help={
              <span className={cn(status.state === "error" && "text-danger")}>
                {UPDATE_WORDS[status.state]}
                {status.version ? ` Version ${status.version}.` : ""}
                {status.state === "downloading" && typeof status.progress === "number" ? ` ${Math.round(status.progress)}%.` : ""}
                {status.message ? ` ${status.message}` : ""}
                {status.state === "ready" ? " It installs when you quit the app." : ""}
                {installNote ? ` ${installNote}` : ""}
              </span>
            }
          >
            <div className="flex items-center gap-2">
              {status.state === "ready" && (
                <Button size="sm" variant="secondary" onClick={install} disabled={running}
                  title={running ? "Not while capturing: installing restarts the app and the engine" : undefined}>
                  Install now
                </Button>
              )}
              <Button size="sm" variant="secondary" onClick={check} disabled={status.state === "checking" || status.state === "downloading"}>
                {status.state === "checking" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                Check now
              </Button>
            </div>
          </LocalRow>
        </>
      )}
    </section>
  );
}

function About() {
  const info = useShell((s) => s.info);
  const infoError = useShell((s) => s.infoError);
  const legacy = useShell((s) => s.legacyServer);
  const setOnboardingOpen = useShell((s) => s.setOnboardingOpen);
  const appName = useStore((s) => s.appName);

  const PathRow = ({ label, path, which }: { label: string; path?: string; which: "data" | "logs" | "config" }) => (
    <LocalRow label={label} help={<code className="font-mono text-[11.5px]">{path ? <BreakablePath path={path} /> : "Unknown"}</code>}>
      {DESKTOP ? (
        <Button size="sm" variant="secondary" onClick={() => DESKTOP?.openPath(which)}>
          <FolderOpen className="h-3.5 w-3.5" /> Open
        </Button>
      ) : path ? (
        <Button size="sm" variant="ghost" onClick={async () => { if (await copyText(path)) toast("Path copied"); }}>
          <Copy className="h-3.5 w-3.5" /> Copy
        </Button>
      ) : null}
    </LocalRow>
  );

  return (
    <section className="grid">
      <LocalHeader title="About" description={`${appName}: live subtitles for a spoken event.`} />
      {legacy && <Notice tone="info" icon={Info}>This captions server predates the desktop app, so it does not describe itself.</Notice>}
      {infoError && !legacy && <Notice tone="fault" icon={AlertCircle}>{infoError}</Notice>}
      {info && (
        <>
          <LocalRow label="Version" help={`Build ${info.commit || "unknown"}. ${info.mode === "desktop" ? "Started by the desktop app" : "Started from the command line"}${info.port ? `, on port ${info.port}` : ""}.`}>
            <span className="text-sm text-fg tabular">{info.version}</span>
          </LocalRow>
          <LocalRow label="Where keys are kept" help={info.keyring_backend === "file"
            ? "In a file readable only by this user, because no system keychain was available."
            : "In the system keychain. Keys never leave this computer except to the service they belong to."}>
            <span className="text-sm text-fg">{info.keyring_backend === "file" ? "Protected file" : info.keyring_backend}</span>
          </LocalRow>
          <PathRow label="Data folder" path={info.data_dir} which="data" />
          <PathRow label="Logs" path={info.log_path ?? undefined} which="logs" />
          <PathRow label="Settings file" path={info.config_path} which="config" />
          {info.glossary && (
            <LocalRow label="Glossary" help={info.glossary.loaded
              ? `${info.glossary.path ? `From ${info.glossary.path}. ` : ""}${info.glossary.error ? `${info.glossary.error} ` : ""}No Gujarati reader has reviewed it yet.`
              : info.glossary.error || "Not loaded."}>
              <span className={cn("text-sm tabular", info.glossary.loaded && !info.glossary.error ? "text-fg" : "text-warn")}>
                {info.glossary.loaded ? `${info.glossary.terms ?? 0} terms` : "Not loaded"}
              </span>
            </LocalRow>
          )}
        </>
      )}
      {!legacy && (
        <LocalRow label="First-time setup" help="Walk through keys, input, glossary and the overlay again. Nothing is changed until you save a step.">
          <Button size="sm" variant="secondary" onClick={() => setOnboardingOpen(true)}>Run setup again</Button>
        </LocalRow>
      )}
    </section>
  );
}

