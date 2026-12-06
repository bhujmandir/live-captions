import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "@/store";
import { api, apiErrorMessage } from "@/api";
import { appApi } from "@/app-api";
import { startDevice } from "@/device-pick";
import { CaptionRenderer } from "@/components/CaptionRenderer";
import { LinkBanner, LinkChip } from "@/components/ConnectionStatus";
import { DevicePicker } from "@/components/DevicePicker";
import { LevelMeter } from "@/components/LevelMeter";
import { OverlayUrlCard } from "@/components/OverlayUrlCard";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Notice } from "@/components/ui/misc";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { useShell } from "@/shell/app-state";
import { formatElapsed } from "@/status";
import { useDevices } from "./useDevices";
import { Screen } from "./Screen";
import {
  ArrowLeftRight, AlertCircle, FileAudio, Mic, Upload, Download, X, Loader2, Activity, Square,
} from "lucide-react";
import { cn } from "@/lib/utils";

export function LiveScreen() {
  const running      = useStore((s) => s.running);
  const conn         = useStore((s) => s.conn);
  const audioPeak    = useStore((s) => s.audioPeak);
  const langSource   = useStore((s) => s.langSource);
  const langTarget   = useStore((s) => s.langTarget);
  const audioSource  = useStore((s) => s.audioSource);
  const audioFile     = useStore((s) => s.audioFile);
  const audioFileName = useStore((s) => s.audioFileName);
  const lastSessionSrt = useStore((s) => s.lastSessionSrt);
  const setAudioSource = useStore((s) => s.setAudioSource);
  const setAudioFile   = useStore((s) => s.setAudioFile);
  const setAudioPeak   = useStore((s) => s.setAudioPeak);
  const settings     = useStore((s) => s.settings);
  const setRunning   = useStore((s) => s.setRunning);
  const setLangs     = useStore((s) => s.setLangs);
  const sarvamLangs  = useStore((s) => s.sarvamLangs);
  const startedAt    = useShell((s) => s.captureStartedAt);

  const dev = useDevices();
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState<string>("");
  const [confirmStop, setConfirmStop] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadedSize, setUploadedSize] = useState<number | null>(null);
  const [monitoring, setMonitoring] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Update both the local store and the server when a language changes.
  // Without the optimistic local update the <select> snaps back, because it
  // is controlled by store state and the server's broadcast races the click.
  const changeLangs = (src: string, tgt: string) => {
    setLangs(src, tgt);
    api.setDirection(src, tgt).catch((e) => setErr(apiErrorMessage(e)));
  };

  const handleFlip = async () => {
    setErr(""); setBusy(true);
    setLangs(langTarget, langSource);
    try { await api.setDirection(langTarget, langSource); }
    catch (e) { setErr(apiErrorMessage(e)); }
    finally { setBusy(false); }
  };

  const handleUpload = async (file: File) => {
    setErr(""); setUploading(true);
    try {
      const r = await api.uploadAudio(file);
      setAudioFile(r.path, r.name);
      setUploadedSize(r.size);
    } catch (e) {
      setErr(apiErrorMessage(e));
      setAudioFile("", "");
      setUploadedSize(null);
    } finally {
      setUploading(false);
    }
  };

  const clearFile = () => {
    setAudioFile("", "");
    setUploadedSize(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // ── Level check before Start ─────────────────────────────────
  // Opt-in: it opens the input device. The server releases it on Start.
  const stopMonitor = async () => {
    setMonitoring(false);
    try { await appApi.monitorStop(); } catch { /* nothing to stop */ }
    if (!useStore.getState().running) setAudioPeak(null);
  };
  const toggleMonitor = async () => {
    if (monitoring) { await stopMonitor(); return; }
    if (!dev.selected) return;
    setErr("");
    try {
      await appApi.monitorStart(dev.selected);
      setMonitoring(true);
    } catch (e: any) {
      setErr(e?.status === 409 ? "The input is already in use by the capture." : (e?.message ?? "Could not open the input."));
    }
  };
  useEffect(() => () => { if (monitoringRef.current) appApi.monitorStop().catch(() => {}); }, []);
  const monitoringRef = useRef(false);
  useEffect(() => { monitoringRef.current = monitoring; }, [monitoring]);
  useEffect(() => { if (running) setMonitoring(false); }, [running]);
  useEffect(() => { if (monitoring) stopMonitor(); /* device changed */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dev.selected]);

  const handleStart = async () => {
    setErr(""); setBusy(true); setRunning(true);
    setMonitoring(false);
    try {
      const body: any = {
        source: audioSource,
        source_lang: langSource,
        target_lang: langTarget,
        sarvam: {
          model:                settings.sarvamModel,
          high_vad_sensitivity: settings.sarvamHighVad,
          vad_signals:          settings.sarvamVadSignals,
          force_flush_sec:      settings.sarvamForceFlushSec,
          min_coverage:         settings.sarvamMinCoverage,
          lag_limit_sec:        settings.sarvamLagLimitSec,
        },
        gate: {
          silence_threshold: settings.silencePct / 100.0,
          hangover_sec:      settings.hangoverSec,
        },
      };
      if (audioSource === "device") {
        Object.assign(body, startDevice(dev.devices, dev.selected));
        dev.remember(dev.selected);
      } else body.file = audioFile;
      await api.startCapture(body);
    } catch (e) {
      setErr(apiErrorMessage(e));
      setRunning(false);
    } finally { setBusy(false); }
  };

  const handleStop = async () => {
    setConfirmStop(false);
    setBusy(true); setRunning(false);
    try { await api.stopCapture(); }
    catch (e) { setErr(apiErrorMessage(e)); }
    finally { setBusy(false); }
  };

  const noInput = audioSource === "device" ? !dev.selected : !audioFile;
  const serverDown = conn !== "open";
  const startBlocked = busy || serverDown || noInput;
  const blockedWhy = serverDown
    ? "Waiting for the captions server."
    : noInput
      ? (audioSource === "device" ? "Choose an input first." : "Choose an audio file first.")
      : null;

  const threshold = settings.silencePct / 100;

  return (
    <Screen
      title="Live"
      description="Start the captions, check the input, and watch what the hall reads."
      actions={running ? <LinkChip /> : undefined}
      scroll
    >
      <div className="grid gap-4">
        <LinkBanner />

        <div className="grid items-start gap-6 grid-cols-[minmax(0,1fr)_300px]">
          {/* ── What the hall reads ─────────────────────────── */}
          <div className="grid min-w-0 gap-3">
            <HallPreview />
            <DeskLines />
          </div>

          {/* ── The controls ────────────────────────────────── */}
          <aside className="grid gap-5" aria-label="Capture controls">
            <div className="grid gap-2.5">
              {running ? (
                <div className="grid gap-3 rounded-xl border border-rec/30 bg-rec/[0.07] p-4">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-2 text-sm font-semibold text-fg">
                      <span aria-hidden className="h-2.5 w-2.5 rounded-full bg-rec rec-pulse" />
                      Capturing
                    </span>
                    <span className="text-sm text-fgMuted tabular">
                      {startedAt ? <Elapsed since={startedAt} /> : null}
                    </span>
                  </div>
                  <Button
                    variant="danger"
                    size="lg"
                    className="w-full"
                    onClick={() => setConfirmStop(true)}
                    disabled={busy}
                  >
                    <Square className="h-3.5 w-3.5 fill-current" aria-hidden />
                    Stop captions
                  </Button>
                </div>
              ) : (
                <Button
                  variant="primary"
                  className="h-14 w-full rounded-xl text-base"
                  onClick={handleStart}
                  disabled={startBlocked}
                >
                  {busy ? <Loader2 className="h-5 w-5 animate-spin" aria-hidden /> : null}
                  {busy ? "Starting" : "Start captions"}
                </Button>
              )}
              {!running && blockedWhy && !busy && (
                <p className="text-center text-xs text-fgMuted">{blockedWhy}</p>
              )}
            </div>

            {err && (
              <Notice tone="fault" icon={AlertCircle} title="That did not work">
                {err}
              </Notice>
            )}

            {!running && lastSessionSrt && (
              <Notice
                tone="ok"
                icon={Download}
                title="Session saved"
                action={
                  <Button variant="secondary" size="sm" asChild>
                    <a href={lastSessionSrt} download={lastSessionSrt.split("/").pop() || "captions.srt"}>SRT</a>
                  </Button>
                }
              >
                Subtitles from the file are ready to download.
              </Notice>
            )}

            <RailGroup title="Input">
              <Segmented
                aria-label="Audio source"
                value={audioSource}
                onChange={(v) => setAudioSource(v)}
                disabled={running}
                size="sm"
                className="w-full"
                options={[
                  { value: "device", label: <><Mic className="h-3.5 w-3.5" aria-hidden /> Microphone</> },
                  { value: "file", label: <><FileAudio className="h-3.5 w-3.5" aria-hidden /> Audio file</> },
                ]}
              />

              {audioSource === "device" ? (
                <div className="grid gap-2">
                  <DevicePicker
                    id="live-device"
                    ariaLabel="Input device"
                    devices={dev.devices}
                    loaded={dev.loaded}
                    selected={dev.selected}
                    onChoose={dev.choose}
                    disabled={running}
                  />
                  {dev.missing && !dev.selected && (
                    <p className="flex items-start gap-1.5 text-xs text-warn">
                      <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
                      <span>
                        {dev.missing.name}
                        {dev.missing.hostApi ? ` (${dev.missing.hostApi})` : ""} was used last time and is not
                        in the list now. Choose the input to use.
                      </span>
                    </p>
                  )}
                </div>
              ) : (
                <div className="grid gap-2">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="audio/*,video/*"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleUpload(f);
                    }}
                  />
                  {audioFile ? (
                    <div className="flex h-9 items-center gap-2 rounded-md border border-border bg-sunken/60 px-3 text-sm">
                      <FileAudio className="h-4 w-4 shrink-0 text-accentInk" aria-hidden />
                      <span className="flex-1 truncate">{audioFileName || audioFile}</span>
                      {uploadedSize != null && (
                        <span className="shrink-0 text-xs text-fgMuted tabular">{formatBytes(uploadedSize)}</span>
                      )}
                      {!running && (
                        <button type="button" onClick={clearFile} className="text-fgSubtle hover:text-fg" aria-label="Remove the file">
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  ) : (
                    <Button
                      variant="outline"
                      className="justify-start"
                      disabled={running || uploading}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                      {uploading ? "Uploading" : "Choose an audio file"}
                    </Button>
                  )}
                </div>
              )}

              <LevelMeter peak={audioPeak} threshold={threshold} active={running || monitoring} />
              {!running && audioSource === "device" && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="justify-self-start -ml-2"
                  onClick={toggleMonitor}
                  disabled={!dev.selected || serverDown}
                  aria-pressed={monitoring}
                >
                  <Activity className="h-3.5 w-3.5" aria-hidden />
                  {monitoring ? "Stop checking the level" : "Check the level before starting"}
                </Button>
              )}
            </RailGroup>

            <RailGroup title="Direction">
              <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5">
                <Select
                  aria-label="Spoken language"
                  value={langSource}
                  onChange={(e) => changeLangs(e.target.value, langTarget)}
                  className="h-8 text-xs"
                >
                  {sarvamLangs.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
                </Select>
                <Button variant="ghost" size="iconSm" onClick={handleFlip} disabled={busy}
                  aria-label="Swap spoken and caption languages" title="Swap the direction">
                  <ArrowLeftRight className="h-3.5 w-3.5" />
                </Button>
                <Select
                  aria-label="Caption language"
                  value={langTarget}
                  onChange={(e) => changeLangs(langSource, e.target.value)}
                  className="h-8 text-xs"
                >
                  {sarvamLangs.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
                </Select>
              </div>
              {running && (
                <p className="text-2xs text-fgSubtle">Changing direction while capturing reopens the speech link for about a second.</p>
              )}
            </RailGroup>

            <RailGroup title="Overlay URL" hint="Paste into your video mixer's browser input.">
              <OverlayUrlCard compact />
            </RailGroup>
          </aside>
        </div>
      </div>

      <Dialog open={confirmStop} onOpenChange={setConfirmStop}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Stop captions?</DialogTitle>
            <DialogDescription>
              The overlay goes blank in the hall and on the stream, and the YouTube feeds stop
              receiving captions. You can start again at any time.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setConfirmStop(false)} autoFocus data-autofocus>Keep capturing</Button>
            <Button variant="dangerSolid" onClick={handleStop}>Stop captions</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Screen>
  );
}

function RailGroup({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-2.5 border-t border-line pt-4">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-fg">{title}</h2>
        {hint && <span className="text-2xs text-fgSubtle">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{formatElapsed(now - since)}</>;
}

/**
 * The overlay as the hall would draw it: the real renderer, at the stage's
 * proportions, scaled to fit. Not an approximation — the same component the
 * vMix input runs, so a line that clips here clips there.
 */
function HallPreview() {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0);
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const recalc = () => setScale(el.clientWidth / 1920);
    recalc();
    const ro = new ResizeObserver(recalc);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const running = useStore((s) => s.running);
  const empty   = useStore((s) => s.visibleLines.length === 0);
  return (
    <figure className="grid gap-2">
      <div
        ref={wrapRef}
        className="relative w-full overflow-hidden rounded-xl bg-[#08080b] ring-1 ring-line"
        style={{ aspectRatio: "16 / 9" }}
      >
        {/* Faint frame lines so an empty stage still reads as a picture. */}
        <div aria-hidden className="absolute inset-[6%] rounded-sm border border-dashed border-white/[0.05]" />
        {scale > 0 && <CaptionRenderer stageScale={scale} desk />}
        {!running && empty && (
          <p className="pointer-events-none absolute inset-x-0 top-[38%] text-center text-sm text-white/35">
            Captions appear here once they start.
          </p>
        )}
      </div>
      <figcaption className="text-2xs text-fgSubtle">
        The overlay as the video mixer draws it. Whether it is on air can only be seen on the output itself.
      </figcaption>
    </figure>
  );
}

/** The two lines the hall cannot see yet: queued and building. Desk only. */
function DeskLines() {
  const queued   = useStore((s) => s.lineQueue[0]?.text ?? "");
  const more     = useStore((s) => Math.max(0, s.lineQueue.length - 1));
  const building = useStore((s) => s.building);
  const speaking = useStore((s) => s.partialActive);
  const dropped  = useStore((s) => s.linesDropped);

  return (
    <div className="grid gap-px overflow-hidden rounded-lg border border-line bg-line text-sm">
      <DeskRow label="Queued" hint="Complete, waiting its turn to scroll on">
        {queued ? <span className="text-fg">{queued}</span> : <span className="text-fgSubtle">Nothing waiting</span>}
        {more > 0 && <span className="ml-2 text-2xs text-fgSubtle tabular">+{more} more</span>}
      </DeskRow>
      <DeskRow label="Building" hint="Arriving, not yet a whole line. Never shown to the hall.">
        {building ? <span className="text-fgMuted">{building}</span> : <span className="text-fgSubtle">{speaking ? "Speech arriving" : "Nothing arriving"}</span>}
        {speaking && <span className="ml-2 inline-flex items-center gap-1 text-2xs text-accentInk"><span className="h-1 w-1 rounded-full bg-accent animate-breathe" aria-hidden />speaking</span>}
      </DeskRow>
      {dropped > 0 && (
        <DeskRow label="Dropped" hint="Completed lines this page never showed, because speech outran the scroll">
          <span className="text-warn tabular">{dropped} line{dropped === 1 ? "" : "s"} dropped this session</span>
        </DeskRow>
      )}
    </div>
  );
}

function DeskRow({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[84px_1fr] items-baseline gap-3 bg-surface px-3.5 py-2.5">
      <span className="text-xs font-medium text-fgMuted" title={hint}>{label}</span>
      <p className={cn("min-w-0 truncate")}>{children}</p>
    </div>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
