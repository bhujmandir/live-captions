import { lazy, Suspense, useEffect } from "react";
import { viewFromSearch } from "@/route";
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/jetbrains-mono";
import { useStore } from "@/store";
import { connectWs } from "@/api";
import { startTheme, applyAccentShades } from "@/theme";
import { startPointerGuard } from "@/lib/pointer-guard";
import { Sidebar } from "@/shell/Sidebar";
import { StatusStrip } from "@/shell/StatusStrip";
import { PortBanner } from "@/shell/PortBanner";
import { usePortStatusFeed } from "@/shell/port-feed";
import { useShell, useSurfacePoll } from "@/shell/app-state";
import { Toaster } from "@/components/ui/toast";
import { LiveScreen } from "@/screens/LiveScreen";
import { TranscriptTab } from "@/tabs/TranscriptTab";
import { OutputsTab } from "@/tabs/OutputsTab";
import { RulesTab } from "@/tabs/RulesTab";

// Heavier, less-visited screens load when first opened.
const AppearanceScreen  = lazy(() => import("@/screens/AppearanceScreen"));
const PreferencesScreen = lazy(() => import("@/screens/PreferencesScreen"));
const Onboarding        = lazy(() => import("@/screens/Onboarding"));

export default function OperatorApp() {
  const tab = useStore((s) => s.tab);
  const onboardingOpen = useShell((s) => s.onboardingOpen);
  const loadInfo = useShell((s) => s.loadInfo);

  useEffect(() => {
    const stopTheme = startTheme();
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
    if (accent) applyAccentShades(accent);
    // The tray's "Preferences…" opens `/?view=settings`.
    const { tab: urlTab, section } = viewFromSearch(window.location.search);
    if (urlTab) useStore.getState().setTab(urlTab);
    if (section) useShell.getState().setPrefsSection(section);
    connectWs();
    loadInfo();
    const stopGuard = startPointerGuard();
    return () => { stopTheme(); stopGuard(); };
  }, [loadInfo]);

  useSurfacePoll();
  usePortStatusFeed();

  return (
    <div className="app-root flex h-full min-h-0 flex-col">
      <div className="grid min-h-0 flex-1 grid-cols-[212px_1fr]">
        <Sidebar />
        <main className="relative flex min-h-0 min-w-0 flex-col overflow-hidden">
          {/* Above every screen, never over one: a port fallback is said here. */}
          <PortBanner />
          <div className="relative min-h-0 flex-1">
            {tab === "live" && <LiveScreen />}
            {tab === "transcript" && <TranscriptTab />}
            {tab === "outputs" && <OutputsTab />}
            {tab === "rules" && <RulesTab />}
            <Suspense fallback={null}>
              {tab === "appearance" && <AppearanceScreen />}
              {tab === "preferences" && <PreferencesScreen />}
            </Suspense>
          </div>
        </main>
      </div>
      <StatusStrip />
      <Toaster />
      {onboardingOpen && (
        <Suspense fallback={<div className="fixed inset-0 z-50 bg-bg" />}>
          <Onboarding />
        </Suspense>
      )}
    </div>
  );
}
