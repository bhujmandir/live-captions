import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "@/store";
import { CaptionRenderer } from "@/components/CaptionRenderer";
import { DraggableRect, type Bounds, type SnapInfo } from "@/components/DraggableRect";
import { SnapGuides } from "@/components/SnapGuides";
import { ScrubNumber } from "@/components/ScrubNumber";
import { ProfileBar } from "@/components/ProfileBar";
import { OverlayUrlCard } from "@/components/OverlayUrlCard";
import { BackgroundLibrary, useBackgrounds } from "@/components/BackgroundLibrary";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Segmented } from "@/components/ui/segmented";
import { Kbd } from "@/components/ui/misc";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from "@/components/ui/menu";
import { CAPTION_FONTS, backgroundUrl, toggleTextPanel, type Settings } from "@/settings";
import { readStored, writeStored } from "@/env";
import {
  linesThatFit, preferenceExceedsArea, largestFontSizeFor,
  observedArrivalMs, dwellFloorIsUnsafe, safeDwellCeilingMs,
} from "@/fit";
import { Screen } from "./Screen";
import { AlertTriangle, ChevronDown, Image as ImageIcon, Redo2, Sparkles, Undo2 } from "lucide-react";
import { cn } from "@/lib/utils";

// Where and how the overlay draws the captions, edited as a caption PROFILE.
//
// The bar at the top says which profile is on the stage and whether it is
// saved. The stage is the real renderer at 1920×1080 scale, with sample text
// while nothing is live and the caption area and reserved block drawn over it
// to drag. It stays in view while the inspector beside it scrolls.
//
// What is behind the stage is a PREVIEW choice (checkerboard, dark, light, a
// picture of the hall) and never reaches the overlay; what is in the profile's
// Background group does.

const STAGE: Bounds = { x: 0, y: 0, w: 1920, h: 1080 };

const SAMPLE_TEXT =
  "This is how the captions read on the hall screen. Each finished line comes in at the bottom " +
  "and the oldest one leaves at the top, so the line before is still there while the next arrives.";

type Backdrop = "checker" | "dark" | "light" | `pic:${string}`;
const BACKDROP_KEY = "appearance-backdrop";
const SAMPLE_KEY = "appearance-sample";

function readBackdrop(): Backdrop {
  const v = readStored(BACKDROP_KEY);
  return v === "dark" || v === "light" || v === "checker" || (v && v.startsWith("pic:")) ? (v as Backdrop) : "checker";
}

export default function AppearanceScreen() {
  const settings      = useStore((s) => s.settings);
  const updateSet     = useStore((s) => s.updateSettings);
  const commit        = useStore((s) => s.commitSettings);
  const undo          = useStore((s) => s.undoSettings);
  const redo          = useStore((s) => s.redoSettings);
  const canUndo       = useStore((s) => s.settingsHistory.length > 0 || s.settings !== s.settingsCommitted);
  const canRedo       = useStore((s) => s.settingsFuture.length > 0);
  const activeRect    = useStore((s) => s.activeRect);
  const setActiveRect = useStore((s) => s.setActiveRect);
  const testRender    = useStore((s) => s.testRender);
  const [snaps, setSnaps] = useState<SnapInfo[]>([]);
  const [backdrop, setBackdropState] = useState<Backdrop>(readBackdrop);
  const [sample, setSampleState] = useState(() => readStored(SAMPLE_KEY) !== "0");

  const setBackdrop = (b: Backdrop) => { setBackdropState(b); writeStored(BACKDROP_KEY, b); };
  const setSample = (on: boolean) => { setSampleState(on); writeStored(SAMPLE_KEY, on ? "1" : "0"); };

  // ── Keyboard: nudge, undo, redo ──────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && (e.key.toLowerCase() === "y" || (e.shiftKey && e.key.toLowerCase() === "z"))) {
        e.preventDefault();
        redo();
        return;
      }
      if (mod && e.key.toLowerCase() === "z") {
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
  }, [activeRect, settings, updateSet, commit, undo, redo, setActiveRect]);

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
      description="How the captions look on the hall screen. Edits stay on this page until you save the profile."
      maxWidth="max-w-[1320px]"
      actions={
        <>
          <div className="flex items-center">
            <Button variant="ghost" size="iconSm" onClick={undo} disabled={!canUndo} aria-label="Undo" title="Undo (Ctrl+Z / Cmd+Z)">
              <Undo2 className="h-4 w-4" />
            </Button>
            <Button variant="ghost" size="iconSm" onClick={redo} disabled={!canRedo} aria-label="Redo" title="Redo (Ctrl+Shift+Z / Cmd+Shift+Z)">
              <Redo2 className="h-4 w-4" />
            </Button>
          </div>
          <Button variant="secondary" size="sm" onClick={() => testRender()}
            title="Sends a sample caption through the server to EVERY surface, including the hall overlay">
            <Sparkles className="h-3.5 w-3.5" /> Send a test caption
          </Button>
        </>
      }
    >
      <div className="grid">
        {/* The bar and the stage stay in view while the inspector scrolls:
            whether the stage is saved, and what it looks like, are the two
            things never to lose sight of while changing a setting. */}
        <div className="sticky top-0 z-20 bg-bg pb-4">
          <ProfileBar />
        </div>

        <div className="grid items-start gap-6 grid-cols-[minmax(0,1fr)_320px]">
          <div className="sticky top-[68px] z-10 grid min-w-0 gap-2.5 bg-bg pb-1">
            <div
              ref={wrapRef}
              className="relative w-full overflow-hidden rounded-xl ring-1 ring-line"
              style={{ aspectRatio: "16 / 9" }}
              onClick={() => setActiveRect(null)}
            >
              <StageBackdrop backdrop={backdrop} />
              {scale > 0 && (
                <>
                  <CaptionRenderer stageScale={scale} desk sampleText={sample ? SAMPLE_TEXT : undefined} />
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

            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <BackdropPicker value={backdrop} onChange={setBackdrop} />
              <label className="flex cursor-pointer items-center gap-2 text-xs text-fgMuted">
                <Switch checked={sample} onCheckedChange={setSample} aria-label="Show sample text" />
                Sample text while nothing is live
              </label>
            </div>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-fgSubtle">
              <span>Drag the caption area and the reserved block. Click one to select it.</span>
              <span className="inline-flex items-center gap-1"><Kbd>←</Kbd><Kbd>→</Kbd><Kbd>↑</Kbd><Kbd>↓</Kbd> nudge, with <Kbd>Shift</Kbd> by 10</span>
            </p>
          </div>

          <aside className="grid gap-5" aria-label="Caption appearance">
            <Inspector />
          </aside>
        </div>
      </div>
    </Screen>
  );
}

// ── The preview backdrop (desk only) ───────────────────────────────

function StageBackdrop({ backdrop }: { backdrop: Backdrop }) {
  const style: React.CSSProperties =
    backdrop === "dark" ? { background: "#08080b" }
    : backdrop === "light" ? {
        // A bright, warm scene: the case the panel exists for (a lit stage, a white kurta).
        background: "radial-gradient(ellipse at 50% 35%, #fffaf0 0%, #f3e3c6 45%, #c9ab7e 100%)",
      }
    : backdrop.startsWith("pic:") ? {
        backgroundColor: "#08080b",
        backgroundImage: `url("${backgroundUrl(backdrop.slice(4))}")`,
        backgroundSize: "cover",
        backgroundPosition: "center",
      }
    : {
        // The checkerboard every design tool uses for "nothing here": transparent.
        backgroundColor: "#16161b",
        backgroundImage:
          "linear-gradient(45deg, #202027 25%, transparent 25%), linear-gradient(-45deg, #202027 25%, transparent 25%)," +
          "linear-gradient(45deg, transparent 75%, #202027 75%), linear-gradient(-45deg, transparent 75%, #202027 75%)",
        backgroundSize: "24px 24px",
        backgroundPosition: "0 0, 0 12px, 12px -12px, -12px 0",
      };
  return <div aria-hidden className="absolute inset-0" style={style} />;
}

function BackdropPicker({ value, onChange }: { value: Backdrop; onChange: (b: Backdrop) => void }) {
  const list = useBackgrounds((s) => s.list);
  const load = useBackgrounds((s) => s.load);
  useEffect(() => { if (list === null) load(); }, [list, load]);
  const pic = value.startsWith("pic:") ? value.slice(4) : null;
  return (
    <div className="flex items-center gap-2">
      <span className="text-xs text-fgSubtle" title="What is behind the overlay in this preview only. The hall overlay never shows it.">
        Preview behind
      </span>
      <Segmented<"checker" | "dark" | "light" | "pic">
        aria-label="Preview backdrop"
        size="sm"
        value={pic ? "pic" : (value as "checker" | "dark" | "light")}
        onChange={(v) => {
          if (v === "pic") {
            const first = list?.[0]?.name;
            if (first) onChange(`pic:${pic ?? first}`);
            return;
          }
          onChange(v);
        }}
        options={[
          { value: "checker", label: "Transparent", title: "As the video mixer keys it: nothing behind" },
          { value: "dark", label: "Dark" },
          { value: "light", label: "Bright", title: "A bright scene: where the panel matters" },
          { value: "pic", label: "Picture", disabled: !list || list.length === 0,
            title: list && list.length ? "A picture from the library" : "Upload a picture in Background first" },
        ]}
      />
      {pic && list && list.length > 1 && (
        <Menu>
          <MenuTrigger asChild>
            <Button size="xs" variant="ghost" aria-label="Choose the preview picture">
              <ImageIcon className="h-3.5 w-3.5" /> <ChevronDown className="h-3 w-3" />
            </Button>
          </MenuTrigger>
          <MenuContent className="w-[240px]">
            <MenuLabel>Preview picture</MenuLabel>
            <div className="grid grid-cols-3 gap-1 p-1">
              {list.map((b) => (
                <MenuItem key={b.name} className="p-0" onSelect={() => onChange(`pic:${b.name}`)}>
                  <img src={backgroundUrl(b.name)} alt="" className={cn("aspect-video w-full rounded object-cover ring-1 ring-line",
                    b.name === pic && "ring-2 ring-accent")} />
                </MenuItem>
              ))}
            </div>
          </MenuContent>
        </Menu>
      )}
    </div>
  );
}

// ── The inspector ──────────────────────────────────────────────────

function Inspector() {
  const s   = useStore((st) => st.settings);
  const set = useStore((st) => st.updateSettings);
  const applyPreset = useStore((st) => st.applyLayoutPreset);
  const commit      = useStore((st) => st.commitSettings);
  const editing     = useStore((st) => st.editingProfile);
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
        <div className="grid grid-cols-4 gap-1.5">
          {([["X", "areaX"], ["Y", "areaY"], ["W", "areaW"], ["H", "areaH"]] as const).map(([label, key]) => (
            <Row key={key} label={label} stacked>
              <ScrubNumber value={s[key]} onChange={(v) => set({ [key]: Math.round(v) } as Partial<Settings>)} onCommit={commit}
                min={key === "areaW" || key === "areaH" ? 40 : 0} max={key === "areaX" || key === "areaW" ? 1920 : 1080}
                className={cn(scrub, "w-full")} ariaLabel={`Caption area ${label}`} />
            </Row>
          ))}
        </div>
        <Row label="Lines on screen">
          <ScrubNumber value={s.lines} onChange={(v) => set({ lines: Math.round(v) })} onCommit={commit}
            min={1} max={10} width={56} className={scrub} ariaLabel="Lines" />
        </Row>
        {clipping && (
          <Warn>
            The caption area is {s.areaH}px tall, which holds {fitting} line{fitting === 1 ? "" : "s"} at {s.fontSize}px,
            so it shows {fitting}. Make the area taller, or drop the size to {maxFont}px.
          </Warn>
        )}
      </Group>

      <Group title="Text">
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

      <Group title="Panel behind the text" hint="A translucent slab that keeps white text readable over a bright shot.">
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
          <span className="flex-1 text-sm text-fg">{s.textBgOpacity > 0 ? "On" : "Off"}</span>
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
      </Group>

      <BackgroundGroup />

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

      <Group title="Reserved block">
        <ToggleRow
          label="Keep a block clear of words"
          help="For a logo or lower third inside the caption area. Drag it on the stage."
          checked={s.blockEnabled}
          onChange={(v) => { set({ blockEnabled: v }); commit(); }}
        />
      </Group>

      <Group title="Overlay">
        <ToggleRow
          label="Show “AI-generated subtitles”"
          help="Drawn by the overlay itself, so it is never on screen without the captions."
          checked={s.aiLabel}
          onChange={(v) => { set({ aiLabel: v }); commit(); }}
        />
        <ToggleRow
          label="Fill the full browser width"
          help="For an overlay opened in an ordinary browser window rather than a sized browser input."
          checked={s.overlayFitWidth}
          onChange={(v) => { set({ overlayFitWidth: v }); commit(); }}
        />
        <div className="grid gap-1.5 pt-1">
          <span className="text-xs text-fgMuted">Overlay URL for the video mixer</span>
          <OverlayUrlCard compact initialProfile={editing ?? undefined} />
        </div>
      </Group>
    </>
  );
}

function BackgroundGroup() {
  const s      = useStore((st) => st.settings);
  const set    = useStore((st) => st.updateSettings);
  const commit = useStore((st) => st.commitSettings);
  // "Picture" stays chosen while the library is open with nothing picked yet.
  const [pickingPicture, setPickingPicture] = useState(false);
  const lastColour = useRef(s.bg !== "transparent" && s.bg ? s.bg : "#000000");
  if (s.bg !== "transparent" && s.bg) lastColour.current = s.bg;

  const mode: "none" | "colour" | "picture" =
    s.bgImage || pickingPicture ? "picture" : s.bg === "transparent" || !s.bg ? "none" : "colour";

  return (
    <Group title="Background" hint="Behind the whole overlay. Anything but None covers the video the overlay is laid over.">
      <Segmented<"none" | "colour" | "picture">
        aria-label="Background"
        size="sm"
        className="w-full"
        value={mode}
        onChange={(v) => {
          if (v === "none") { setPickingPicture(false); set({ bg: "transparent", bgImage: "" }); commit(); }
          if (v === "colour") { setPickingPicture(false); set({ bg: lastColour.current, bgImage: "" }); commit(); }
          if (v === "picture") setPickingPicture(true);
        }}
        options={[
          { value: "none", label: "None", title: "Transparent: the video mixer keys the captions over the video" },
          { value: "colour", label: "Colour" },
          { value: "picture", label: "Picture" },
        ]}
      />
      {mode === "colour" && (
        <div className="flex items-center gap-2">
          <input
            type="color"
            aria-label="Background colour"
            value={/^#[0-9a-f]{6}$/i.test(s.bg) ? s.bg : "#000000"}
            onChange={(e) => set({ bg: e.target.value })}
            onBlur={commit}
            className="h-8 w-10 cursor-pointer rounded border border-border bg-transparent"
          />
          <span className="font-mono text-xs text-fgMuted">{s.bg}</span>
        </div>
      )}
      {mode === "picture" && (
        <>
          <BackgroundLibrary
            value={s.bgImage}
            onChange={(name) => { set({ bgImage: name }); commit(); setPickingPicture(false); }}
          />
          {s.bgImage && (
            <>
              <Segmented<"cover" | "contain">
                aria-label="How the picture fits"
                size="sm"
                className="w-full"
                value={s.bgImageFit}
                onChange={(v) => { set({ bgImageFit: v }); commit(); }}
                options={[
                  { value: "cover", label: "Fill the frame", title: "Crop the edges so there are no bars" },
                  { value: "contain", label: "Show it all", title: "Fit inside the frame; the colour shows around it" },
                ]}
              />
              {s.bgImageFit === "contain" && (
                <div className="flex items-center gap-2 text-xs text-fgMuted">
                  <span>Around it:</span>
                  <input
                    type="color"
                    aria-label="Colour around the picture"
                    value={/^#[0-9a-f]{6}$/i.test(s.bg) ? s.bg : "#000000"}
                    onChange={(e) => set({ bg: e.target.value })}
                    onBlur={commit}
                    className="h-7 w-9 cursor-pointer rounded border border-border bg-transparent"
                  />
                  <button type="button" className="text-accentInk hover:underline"
                    onClick={() => { set({ bg: "transparent" }); commit(); }}>
                    transparent
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </Group>
  );
}

function Group({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-3 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <div className="grid gap-0.5">
        <h2 className="text-sm font-semibold text-fg">{title}</h2>
        {hint && <p className="text-xs leading-relaxed text-fgSubtle">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

function Warn({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-1.5 text-xs text-warn">
      <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>{children}</span>
    </p>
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
