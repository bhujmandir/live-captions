import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import { api } from "./api";
import { useStore } from "./store";
import { params } from "./env";

// Overlay mode (PP Web Object) must render with a transparent body so
// chroma-key isn't required. Detected from the URL before React mounts
// so there's no flash of dark background.
// Through `env.ts` like every other browser-global read. Parsing `location`
// here a second time is how the two copies drift: this file decides whether
// the body is transparent, `settings.ts` decides whether the chrome renders,
// and if they ever disagree the overlay gets a dark background on the hall
// screen with no error anywhere.
const isOverlay = params().get("overlay") === "1";
if (isOverlay) {
  document.body.classList.add("overlay");
}

const rootEl = document.getElementById("root")!;
const root   = ReactDOM.createRoot(rootEl);

// Boot config drives document.title, the --accent CSS variable, and the
// lang dropdowns. The React UI is hard-coupled to its contents (empty
// sarvamLangs ⇒ empty Source/Target selects ⇒ unusable Live tab), so a
// failure here is fatal for the surface. We render a blocking error
// page with the failure detail and a retry button instead of silently
// falling back — better the operator sees "can't reach server" than a
// half-rendered UI that mysteriously won't start.
async function boot() {
  // The overlay does not wait for anything.
  //
  // The gate below is right for the operator UI and WRONG for the hall, and
  // the two are the same bundle. The overlay reads nothing from /api/config
  // — no branding, no language matrix — so waiting on it buys nothing and
  // costs everything: a server that accepts the socket and then never
  // answers leaves the hall screen with no React mounted at all. Not just no
  // captions — nothing able to SAY there are no captions, which is the exact
  // failure of the 3 September outage. Render first; apply the config if and when
  // it turns up.
  if (isOverlay) {
    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
    api.getConfig()
      .then((cfg) => useStore.getState().applyConfig(cfg))
      .catch((e: any) => console.error(
        "[overlay] /api/config failed; the overlay runs without it:",
        e?.message ? String(e.message) : String(e),
      ));
    return;
  }

  try {
    const cfg = await api.getConfig();
    useStore.getState().applyConfig(cfg);
    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  } catch (e: any) {
    const detail = e?.message ? String(e.message) : String(e);
    // Why BootError is never the overlay's failure, handled above: that card
    // is opaque (`bg-bg`, which defeats body.overlay's transparency) and it
    // composites a full-screen "server unreachable" panel over the programme
    // feed, in front of the hall and on the stream. It also uses flex `gap`
    // and `inset`, which vite.config.ts documents as unlayoutable on vMix's
    // Chromium 51 -- so it would be opaque AND mispositioned, with a Retry
    // button nobody can click on an LED wall.
    //
    // The overlay's failure is a transparent stage that says CAPTIONS
    // OFFLINE once the socket has been gone ten seconds. See
    // components/OfflineNotice.tsx.
    root.render(<BootError detail={detail} onRetry={boot} />);
  }
}

function BootError({ detail, onRetry }: { detail: string; onRetry: () => void }) {
  const [retrying, setRetrying] = React.useState(false);
  const handleRetry = async () => {
    setRetrying(true);
    try   { await onRetry(); }
    finally { setRetrying(false); }
  };
  return (
    <div className="app-root min-h-screen flex items-center justify-center p-6">
      <div className="w-full max-w-[440px] rounded-xl bg-surface p-7 shadow-float">
        <div className="flex items-center gap-2 text-sm font-semibold text-danger">
          <span aria-hidden className="inline-block h-2 w-2 rotate-45 rounded-[1px] bg-danger" />
          The captions server is not answering
        </div>
        <p className="mt-2 text-sm text-fgMuted">
          This page needs the server for its settings and languages, and could not reach it. If the desktop app is open it
          restarts the server by itself; otherwise start it on the captions computer.
        </p>
        <pre className="mt-4 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-sunken px-3 py-2.5 font-mono text-[11.5px] text-fgMuted">
          {detail || "No detail was given."}
        </pre>
        <div className="mt-5 flex justify-end">
          <button
            onClick={handleRetry}
            disabled={retrying}
            className="inline-flex h-9 items-center justify-center rounded-md bg-fg px-4 text-sm font-semibold text-bg hover:bg-fg/90 disabled:opacity-50"
          >
            {retrying ? "Trying again" : "Try again"}
          </button>
        </div>
      </div>
    </div>
  );
}

boot();
