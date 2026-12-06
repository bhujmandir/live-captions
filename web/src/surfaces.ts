// What the status strip says about surfaces, from GET /api/overlay-status.
//
// A surface is one browser rendering the captions and reporting what it
// believes is on screen. This counts them and notices when they disagree —
// and it is deliberately slow to say so. Reports arrive every five seconds
// and lines change every second or two, so two healthy surfaces are often a
// line apart at the instant they are read. Calling that a fault would teach
// the operator to ignore the one warning that matters, so a disagreement only
// counts once it has held across two reads in a row.
//
// None of this says whether captions are ON AIR. Nothing inside the tool can
// (see CONTEXT.md); the strip says "reporting", never "on air".

export type SurfaceReport = {
  surface: string;
  stale?: boolean;
  on_screen?: string;
  profile?: { name: string; found: boolean } | null;
  error?: string;
};

export type SurfaceSummary = {
  /** Fresh surfaces of any kind, including operator pages. */
  reporting: number;
  /** Fresh overlay surfaces: what vMix (or a spare screen) loaded. */
  overlays: number;
  /** Overlays that have gone quiet. A closed operator tab is not news. */
  stale: number;
  /** Fresh surfaces of either kind blank while another fresh one shows words,
   *  right now. describeSurfaces() says overlays and operator pages apart. */
  blankWhileOthersShow: string[];
  /** Fresh overlays on a profile the server does not have. */
  missingProfile: string[];
};

const isOverlaySurface = (s: SurfaceReport) => s.surface.startsWith("overlay-");
const isOverlayName = (name: string) => name.startsWith("overlay-");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function summarizeSurfaces(reports: SurfaceReport[] | undefined | null): SurfaceSummary {
  const list = Array.isArray(reports) ? reports.filter((r) => r && typeof r.surface === "string" && !r.error) : [];
  const fresh = list.filter((r) => !r.stale);
  const showing = fresh.filter((r) => (r.on_screen ?? "").trim() !== "");
  const blank = showing.length > 0 ? fresh.filter((r) => (r.on_screen ?? "").trim() === "") : [];
  return {
    reporting: fresh.length,
    overlays: fresh.filter(isOverlaySurface).length,
    stale: list.filter((r) => r.stale && isOverlaySurface(r)).length,
    blankWhileOthersShow: blank.map((r) => r.surface),
    missingProfile: fresh.filter((r) => isOverlaySurface(r) && r.profile && r.profile.found === false).map((r) => r.surface),
  };
}

/**
 * The surfaces that have disagreed on two consecutive reads.
 *
 * `previous` is the last read's `blankWhileOthersShow`; only names in both
 * count. One read of disagreement is the normal skew between reports.
 */
export function sustainedDisagreement(previous: string[], current: string[]): string[] {
  const before = new Set(previous);
  return current.filter((s) => before.has(s));
}

/**
 * The strip's words for the surfaces, and how loudly to say them.
 *
 * It leads with overlays: the pages vMix (or a spare screen) loaded. Operator
 * pages report too, from their own preview, but an operator page is nobody's
 * output, so it is never counted as one and never raises the tone. When one
 * is out of step it is said separately, as a page, so the label can never
 * read "0 overlays, 1 differs".
 */
export function describeSurfaces(sum: SurfaceSummary, disagreeing: string[]): {
  label: string;
  tone: "ok" | "warn" | "idle";
  detail: string;
} {
  const o = sum.overlays;
  const operators = sum.reporting - o;
  const blankOverlays = disagreeing.filter(isOverlayName).length;
  const blankPages = disagreeing.length - blankOverlays;
  const missing = sum.missingProfile.length;

  const parts: string[] = [];
  parts.push(o === 0
    ? "No overlay has reported recently. The vMix overlay reports every few seconds once its page has loaded."
    : `${plural(o, "overlay")} reporting.`);
  if (blankOverlays) parts.push(`${plural(blankOverlays, "overlay is", "overlays are")} blank while another surface shows words, on two reads in a row. Look at that output.`);
  if (missing) parts.push(`${plural(missing, "overlay")} asked for a profile that does not exist and ${missing === 1 ? "is" : "are"} showing the default layout.`);
  if (operators > 0) parts.push(`${plural(operators, "operator page")} also reporting, from ${operators === 1 ? "its" : "their"} preview.`);
  if (blankPages) parts.push(`${plural(blankPages, "operator page is", "operator pages are")} blank while others show words, usually a tab left open from before a reload. ${blankPages === 1 ? "It is" : "They are"} not an output.`);
  if (sum.stale) parts.push(`${plural(sum.stale, "overlay")} went quiet.`);
  parts.push("Reporting is not the same as on air: look at the output.");

  const head = o === 0
    ? "No overlay reporting"
    : blankOverlays
      ? `${plural(o, "overlay")}, ${blankOverlays} blank`
      : missing
        ? `${plural(o, "overlay")}, profile missing`
        : `${plural(o, "overlay")} reporting`;
  const label = blankPages ? `${head}, ${plural(blankPages, "page")} out of step` : head;
  const tone = blankOverlays || missing ? "warn" : o === 0 ? "idle" : "ok";
  return { label, tone, detail: parts.join(" ") };
}
