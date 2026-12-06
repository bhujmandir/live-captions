import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "@/store";
import { CaptionRenderer } from "@/components/CaptionRenderer";
import { DraggableRect, type Bounds, type SnapInfo } from "@/components/DraggableRect";
import { SnapGuides } from "@/components/SnapGuides";
import { ScrubNumber } from "@/components/ScrubNumber";
import { ProfilesSection } from "@/components/ProfilesSection";
import { OverlayUrlCard } from "@/components/OverlayUrlCard";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Segmented } from "@/components/ui/segmented";
import { Kbd } from "@/components/ui/misc";
import { CAPTION_FONTS, toggleTextPanel, type Settings } from "@/settings";
import {
  linesThatFit, preferenceExceedsArea, largestFontSizeFor,
  observedArrivalMs, dwellFloorIsUnsafe, safeDwellCeilingMs,
} from "@/fit";
import { Screen } from "./Screen";
import { AlertTriangle, Sparkles, Undo2 } from "lucide-react";
import { cn } from "@/lib/utils";

// Where and how the overlay draws the captions. The stage is the real
// renderer at 1920×1080 scale with the caption area and the reserved block
// drawn over it to drag; the inspector holds everything that is not a
// rectangle. These settings are this browser's (localStorage); a profile saves
// them to the server so a vMix input can load them by name.

const STAGE: Bounds = { x: 0, y: 0, w: 1920, h: 1080 };

export default function AppearanceScreen() {
  const settings      = useStore((s) => s.settings);
  const updateSet     = useStore((s) => s.updateSettings);
  const commit        = useStore((s) => s.commitSettings);
  const undo          = useStore((s) => s.undoSettings);
  const history       = useStore((s) => s.settingsHistory.length);
  const activeRect    = useStore((s) => s.activeRect);
  const setActiveRect = useStore((s) => s.setActiveRect);
  const testRender    = useStore((s) => s.testRender);
  const [snaps, setSnaps] = useState<SnapInfo[]>([]);

  // ── Keyboard: nudge, undo ────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undo();
        return;
      }
      if (e.key === "Escape") { setActiveRect(null); return; }
      if (!activeRect) return;
      const step = e.shiftKey ? 10 : 1;
      let dx = 0, dy = 0;
      if (e.key === "ArrowLeft")  dx = -step;
      if (e.key === "ArrowRight") dx =  step;
      if (e.key === "ArrowUp")    dy = -step;
      if (e.key === "ArrowDown")  dy =  step;
      if (!dx && !dy) return;
      e.preventDefault();
      if (activeRect === "area") {
        updateSet({
          areaX: clamp(settings.areaX + dx, 0, 1920 - settings.areaW),
          areaY: clamp(settings.areaY + dy, 0, 1080 - settings.areaH),
        });
      } else if (activeRect === "block") {
        updateSet({
          blockX: clamp(settings.blockX + dx, settings.areaX, settings.areaX + settings.areaW - settings.blockW),
          blockY: clamp(settings.blockY + dy, settings.areaY, settings.areaY + settings.areaH - settings.blockH),
        });
      }
      commit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeRect, settings, updateSet, commit, undo, setActiveRect]);

  // ── Stage scaling ────────────────────────────────────────────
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

  const areaBounds:  Bounds = { x: settings.areaX, y: settings.areaY, w: settings.areaW, h: settings.areaH };
  const blockBounds: Bounds = { x: settings.blockX, y: settings.blockY, w: settings.blockW, h: settings.blockH };

  return (
    <Screen
      title="Appearance"
      description="Where the captions sit and how they look. Drag the caption area and the reserved block on the stage."
      maxWidth="max-w-[1280px]"
      actions={
        <>
          <Button variant="ghost" size="sm" onClick={undo} disabled={history === 0} title="Undo (Ctrl+Z / Cmd+Z)">
            <Undo2 className="h-3.5 w-3.5" /> Undo
          </Button>
          <Button variant="secondary" size="sm" onClick={() => testRender()} title="Send a sample caption to every surface, including the overlay">
            <Sparkles className="h-3.5 w-3.5" /> Send a test caption
          </Button>
        </>
      }
    >
      <div className="grid items-start gap-6 grid-cols-[minmax(0,1fr)_300px]">
        <div className="grid min-w-0 gap-3">
          <div
            ref={wrapRef}
            className="relative w-full overflow-hidden rounded-xl bg-[#08080b] ring-1 ring-line"
            style={{ aspectRatio: "16 / 9" }}
            onClick={() => setActiveRect(null)}
          >
            {scale > 0 && (
              <>
                <CaptionRenderer stageScale={scale} desk />
                <div style={{
                  position: "absolute", left: 0, top: 0,
                  width: 1920, height: 1080,
                  transform: `scale(${scale})`,
                  transformOrigin: "top left",
                  pointerEvents: "none",
                }}>
                  <SnapGuides snaps={snaps} stageScale={scale} stageW={1920} stageH={1080} />
                  <DraggableRect
                    bounds={areaBounds}
                    onChange={(b) => updateSet({ areaX: b.x, areaY: b.y, areaW: b.w, areaH: b.h })}
                    onCommit={commit}
                    selected={activeRect === "area"}
                    onSelect={() => setActiveRect("area")}
                    stageBounds={STAGE}
                    stageScale={scale}
                    color="#ff8c00"
                    label="caption area"
                    onSnap={setSnaps}
                  />
                  {settings.blockEnabled && (
                    <DraggableRect
                      bounds={blockBounds}
                      onChange={(b) => updateSet({ blockX: b.x, blockY: b.y, blockW: b.w, blockH: b.h })}
                      onCommit={commit}
                      selected={activeRect === "block"}
                      onSelect={() => setActiveRect("block")}
                      stageBounds={STAGE}
                      containerBounds={areaBounds}
                      stageScale={scale}
                      color="#5b9cf5"
                      label="reserved block"
                      onSnap={setSnaps}
                    />
                  )}
                </div>
              </>
            )}
          </div>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-fgSubtle">
            <span>Click a rectangle to select it.</span>
            <span className="inline-flex items-center gap-1"><Kbd>←</Kbd><Kbd>→</Kbd><Kbd>↑</Kbd><Kbd>↓</Kbd> nudge, with <Kbd>Shift</Kbd> by 10</span>
            <span>Changes reach an overlay through its URL or profile, on its next load.</span>
          </p>
        </div>

        <aside className="grid gap-5" aria-label="Caption appearance">
          <Inspector />
          <Group title="Overlay URL">
            <OverlayUrlCard compact />
            <ToggleRow
              label="Fill the full browser width"
              help="For an overlay opened in an ordinary browser window rather than a sized vMix input."
              checked={settings.overlayFitWidth}
              onChange={(v) => updateSet({ overlayFitWidth: v })}
            />
            <ToggleRow
              label="Show “AI-generated subtitles”"
              help="Drawn by the overlay itself, so it is never on screen without the captions."
              checked={settings.aiLabel}
              onChange={(v) => updateSet({ aiLabel: v })}
            />
          </Group>
          <div className="border-t border-line pt-4">
            <ProfilesSection active />
          </div>
        </aside>
      </div>
    </Screen>
  );
}

function Inspector() {
  const s   = useStore((st) => st.settings);
  const set = useStore((st) => st.updateSettings);
  const applyPreset = useStore((st) => st.applyLayoutPreset);
  const commit      = useStore((st) => st.commitSettings);
  // Where the operator had the panel before they switched it off, so toggling
  // it off to compare and back on does not silently reset their choice.
  const lastPanelOpacity = useRef(0);

  // Say it out loud when the settings do not fit, rather than leaving the
  // operator to spot clipping by eye on a live output.
  const clipping = preferenceExceedsArea(s.lines, s.areaH, s.fontSize);
  const fitting  = linesThatFit(s.areaH, s.fontSize);
  const maxFont  = largestFontSizeFor(s.lines, s.areaH);

  // ⚠️ The dwell trap, said where the knob is: a floor at or above the LINE
  // arrival interval makes the screen fall further behind on every line.
  // Checked against the interval measured in this session, not a constant.
  const arrivalGaps = useStore((st) => st.arrivalGaps);
  const arrivalMs   = observedArrivalMs(arrivalGaps);
  // A test caption lands all its lines at once, which reads as an interval of
  // 0.0s and would advise a hold of 0.0s. Below a third of a second the
  // measurement is a burst, not a speaker, so say nothing.
  const dwellUnsafe = arrivalMs !== null && arrivalMs >= 330
    && dwellFloorIsUnsafe(s.lineMinDwellSec * 1000, arrivalMs);

  const scrub = "h-8 rounded-md border border-border bg-sunken/60 px-2 !text-[12.5px] !font-ui tabular";

  return (
    <>
      <Group title="Layout">
        <Segmented
          aria-label="Layout preset"
          size="sm"
          className="w-full"
          value={s.layoutPreset}
          onChange={(v) => {
            if (v === "custom") set({ layoutPreset: "custom" });
            else applyPreset(v);
            commit();
          }}
          options={[
            { value: "small", label: "Small" },
            { value: "medium", label: "Medium" },
            { value: "large", label: "Large" },
            { value: "custom", label: "Custom" },
          ]}
        />
        <Row label="Lines" htmlFor="lines">
          <ScrubNumber value={s.lines} onChange={(v) => set({ lines: Math.round(v) })} onCommit={commit}
            min={1} max={10} width={56} className={scrub} ariaLabel="Lines" />
        </Row>
        {clipping && (
          <p className="flex items-start gap-1.5 text-xs text-warn">
            <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              The caption area is {s.areaH}px tall, which holds {fitting} line{fitting === 1 ? "" : "s"} at {s.fontSize}px,
              so it shows {fitting}. Make the area taller, or drop the size to {maxFont}px.
            </span>
          </p>
        )}
      </Group>

      <Group title="Type">
        <Select
          aria-label="Font"
          value={s.fontFamily}
          onChange={(e) => { set({ fontFamily: e.target.value }); commit(); }}
          title={CAPTION_FONTS.find((f) => f.id === s.fontFamily)?.note}
          className="h-8 text-xs"
          style={{ fontFamily: CAPTION_FONTS.find((f) => f.id === s.fontFamily)?.stack }}
        >
          {CAPTION_FONTS.map((f) => (
            <option key={f.id} value={f.id} style={{ fontFamily: f.stack }}>{f.name}</option>
          ))}
        </Select>
        <div className="grid grid-cols-2 gap-2">
          <Row label="Size" stacked>
            <ScrubNumber value={s.fontSize} onChange={(v) => set({ fontSize: v })} onCommit={commit}
              min={8} max={200} className={cn(scrub, "w-full")} ariaLabel="Font size" />
          </Row>
          <Row label="Weight" stacked>
            <Select
              aria-label="Font weight"
              value={s.fontWeight}
              onChange={(e) => { set({ fontWeight: parseInt(e.target.value, 10) }); commit(); }}
              className="h-8 text-xs"
            >
              {[300, 400, 500, 600, 700, 800].map((w) => <option key={w} value={w}>{w}</option>)}
            </Select>
          </Row>
        </div>
      </Group>

      <Group title="Timing">
        <div className="grid grid-cols-2 gap-2">
          <Row label="Hold each line" stacked>
            <div className="flex items-center gap-1.5">
              <ScrubNumber value={s.lineMinDwellSec} onChange={(v) => set({ lineMinDwellSec: Math.round(v * 10) / 10 })}
                onCommit={commit} min={0.25} max={10} step={0.05} precision={2}
                className={cn(scrub, "w-full", dwellUnsafe && "!border-danger")} ariaLabel="Minimum hold per line, seconds" />
              <span className="text-xs text-fgSubtle">s</span>
            </div>
          </Row>
          <Row label="Clear after silence" stacked>
            <div className="flex items-center gap-1.5">
              <ScrubNumber value={s.captionMaxDwellSec} onChange={(v) => set({ captionMaxDwellSec: Math.round(v) })}
                onCommit={commit} min={1} max={120} className={cn(scrub, "w-full")} ariaLabel="Clear after, seconds" />
              <span className="text-xs text-fgSubtle">s</span>
            </div>
          </Row>
        </div>
        {dwellUnsafe && arrivalMs !== null && (
          <p className="flex items-start gap-1.5 text-xs text-danger" role="alert">
            <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              Too slow for this speaker. Lines are arriving every {(arrivalMs / 1000).toFixed(1)}s; holding each
              for {s.lineMinDwellSec}s means the scroll falls further behind with every line. Keep it at or
              below {(safeDwellCeilingMs(arrivalMs) / 1000).toFixed(1)}s.
            </span>
          </p>
        )}
      </Group>

      <Group title="Panel and background">
        <div className="flex items-center gap-3">
          <Switch
            aria-label="The panel behind the text"
            checked={s.textBgOpacity > 0}
            onCheckedChange={() => {
              const next = toggleTextPanel(s.textBgOpacity, lastPanelOpacity.current);
              if (s.textBgOpacity > 0) lastPanelOpacity.current = s.textBgOpacity;
              set({ textBgOpacity: next });
              commit();
            }}
          />
          <span className="flex-1 text-sm text-fg">Panel behind the text</span>
          <div className="flex items-center gap-1.5">
            <ScrubNumber
              value={Math.round(s.textBgOpacity * 100)}
              onChange={(v) => set({ textBgOpacity: Math.max(0, Math.min(100, Math.round(v))) / 100 })}
              onCommit={commit} min={0} max={100} width={48} className={scrub} ariaLabel="Panel opacity, percent"
            />
            <span className="text-xs text-fgSubtle">%</span>
          </div>
        </div>
        <Segmented
          aria-label="Panel shape"
          size="sm"
          className="w-full"
          disabled={!(s.textBgOpacity > 0)}
          value={s.panelFixed ? "fixed" : "hug"}
          onChange={(v) => { set({ panelFixed: v === "fixed" }); commit(); }}
          options={[
            { value: "fixed", label: "One fixed panel", title: "Never moves; only the words inside it change" },
            { value: "hug", label: "Hugs each line" },
          ]}
        />
        <div className="flex items-center gap-3">
          <Switch
            aria-label="Transparent background"
            checked={s.bg === "transparent"}
            onCheckedChange={(v) => { set({ bg: v ? "transparent" : "#000000" }); commit(); }}
          />
          <span className="flex-1 text-sm text-fg">Transparent background</span>
          {s.bg !== "transparent" && (
            <input
              type="color"
              aria-label="Background colour"
              value={s.bg || "#000000"}
              onChange={(e) => set({ bg: e.target.value })}
              onBlur={commit}
              className="h-7 w-9 cursor-pointer rounded border border-border bg-transparent"
            />
          )}
        </div>
      </Group>

      <Group title="Reserved block">
        <ToggleRow
          label="Keep a block clear of words"
          help="For a logo or lower third inside the caption area. Drag it on the stage."
          checked={s.blockEnabled}
          onChange={(v) => { set({ blockEnabled: v }); commit(); }}
        />
      </Group>
    </>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-3 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <h2 className="text-sm font-semibold text-fg">{title}</h2>
      {children}
    </section>
  );
}

function Row({ label, children, stacked, htmlFor }: { label: string; children: React.ReactNode; stacked?: boolean; htmlFor?: string }) {
  return (
    <div className={stacked ? "grid gap-1" : "flex items-center justify-between gap-3"}>
      <label htmlFor={htmlFor} className="text-xs text-fgMuted">{label}</label>
      {children}
    </div>
  );
}

function ToggleRow({ label, help, checked, onChange }: {
  label: string; help?: string; checked: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <Switch checked={checked} onCheckedChange={onChange} className="mt-0.5" />
      <span className="grid gap-0.5">
        <span className="text-sm text-fg">{label}</span>
        {help && <span className="text-xs text-fgMuted">{help}</span>}
      </span>
    </label>
  );
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

export type { Settings };
