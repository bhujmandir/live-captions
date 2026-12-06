import { lazy, Suspense } from "react";
import { OverlayView } from "@/OverlayView";
import { isOverlay } from "@/settings";

// The operator page is loaded on demand, so the overlay — the hall's surface,
// running in vMix's Chromium 51 — loads only what it renders: the caption
// store, the renderer and this file. Nothing added to the operator page can
// grow, slow or break the overlay's bundle.
const OperatorApp = lazy(() => import("@/OperatorApp"));

export default function App() {
  if (isOverlay) return <OverlayView />;
  return (
    <Suspense fallback={<div className="h-full bg-bg" />}>
      <OperatorApp />
    </Suspense>
  );
}
