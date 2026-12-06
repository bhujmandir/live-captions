import { useEffect, useMemo, useState } from "react";
import { useStore } from "@/store";
import { api, singleFlight } from "@/api";
import { Button } from "@/components/ui/button";
import { EmptyState, Notice, Skeleton } from "@/components/ui/misc";
import { ConfirmDialog } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { copyText } from "@/desktop";
import { Screen } from "@/screens/Screen";
import type { SessionMeta, SessionDetail } from "@/types";
import { timeAgo, durationStr, cn } from "@/lib/utils";
import { ScrollText, Copy, Trash2, Download, RefreshCw, AlertCircle } from "lucide-react";

// Session-browsing transcript view.
//
// Left: list of sessions on disk, newest-first, with a synthetic
//   "Live" entry pinned at the top while a session is actively
//   running (in-memory captions from the WS feed).
// Right: the selected session's captions in the same render shape the
//   live transcript uses. Past sessions also get a "Download SRT" link
//   when SessionRecorder's sibling .srt file is present.
//
// On WS-driven state changes (a new FINAL arriving, or the active
// session flipping start/stop), we transparently re-fetch the session
// list so the operator's left rail stays accurate.

export function TranscriptTab() {
  const running        = useStore((s) => s.running);
  const liveTranscript = useStore((s) => s.transcript);
  const clearLive      = useStore((s) => s.clearTranscript);

  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // null while loading the past session; set once parsed.
  const [pastDetail, setPastDetail] = useState<SessionDetail | null>(null);
  const [pastLoading, setPastLoading] = useState(false);
  const [pastErr, setPastErr] = useState<string>("");
  const [deleting, setDeleting] = useState<SessionMeta | null>(null);
  const [clearing, setClearing] = useState(false);

  // Refresh session list on mount, when running changes (so "Live"
  // pill toggles), and when new FINALs land (counts on disk update).
  useEffect(() => {
    let cancelled = false;
    const fetchList = () => {
      api.listSessions().then((d) => {
        if (cancelled) return;
        setSessions(d.sessions || []);
        // Default selection: live if running, else newest past session.
        setSelectedId((prev) => {
          if (prev) return prev;
          if (running) return "__live__";
          const first = (d.sessions || [])[0];
          return first ? first.id : "__live__";
        });
      }).catch(() => {});
    };
    fetchList();
    return () => { cancelled = true; };
    // Re-fetch list on running flip + every 5s while running (file
    // size + final_count tick along). When idle we don't poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  // Light polling while a session is recording so file size + count
  // keep up. Stops as soon as the session ends.
  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    const fetchList = singleFlight(() => api.listSessions());
    const id = setInterval(() => {
      fetchList().then((d) => { if (d && !cancelled) setSessions(d.sessions || []); }).catch(() => {});
    }, 5000);
    return () => { cancelled = true; clearInterval(id); };
  }, [running]);

  // Whenever the selection changes to a past session, fetch its
  // detail. The live one renders from store state so no fetch needed.
  useEffect(() => {
    if (!selectedId || selectedId === "__live__") {
      setPastDetail(null); setPastErr("");
      return;
    }
    let cancelled = false;
    setPastLoading(true); setPastErr("");
    api.getSession(selectedId).then((d) => {
      if (cancelled) return;
      setPastDetail(d);
    }).catch((e) => {
      if (cancelled) return;
      setPastErr(String(e?.message || e));
    }).finally(() => {
      if (!cancelled) setPastLoading(false);
    });
    return () => { cancelled = true; };
  }, [selectedId]);

  const liveActive = running;
  const showLive   = selectedId === "__live__";

  // The rows we render in the right pane.
  const rows = useMemo(() => {
    if (showLive) {
      return liveTranscript.map((e) => ({
        ts: e.ts, text: e.text, raw: e.raw, rulesFired: e.rulesFired,
      }));
    }
    if (!pastDetail) return [];
    return pastDetail.finals.map((f) => ({
      ts: f.ts, text: f.text, raw: f.raw, rulesFired: f.rules_fired,
    }));
  }, [showLive, liveTranscript, pastDetail]);

  const copy = async () => {
    const txt = rows.map((e) => {
      const ts = new Date(e.ts).toLocaleTimeString("en-GB", { hour12: false });
      return `[${ts}] ${e.text}`;
    }).join("\n");
    if (await copyText(txt)) toast(`Copied ${rows.length} caption${rows.length === 1 ? "" : "s"}`);
    else toast("This browser would not copy", "fault");
  };

  const refresh = () => api.listSessions().then((d) => setSessions(d.sessions || [])).catch(() => {});

  const selectedMeta = sessions.find((s) => s.id === selectedId);

  return (
    <Screen
      title="Transcript"
      description="Every caption as it was produced, with the words a rule changed. Past sessions are kept on this computer."
      scroll={false}
      maxWidth="max-w-[1180px]"
    >
      <div className="grid h-full min-h-0 grid-cols-[264px_minmax(0,1fr)] overflow-hidden rounded-xl border border-line bg-surface shadow-raise">
        {/* ── Sessions ─────────────────────────────────────── */}
        <aside className="flex min-h-0 flex-col border-r border-line bg-sunken/40">
          <header className="flex h-11 items-center justify-between border-b border-line pl-4 pr-2">
            <h2 className="text-sm font-semibold text-fg">
              Sessions <span className="ml-1 font-normal text-fgSubtle tabular">{sessions.length + (liveActive ? 1 : 0)}</span>
            </h2>
            <Button variant="ghost" size="iconSm" onClick={refresh} aria-label="Refresh the list">
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </header>
          <ul className="flex-1 overflow-y-auto p-1.5">
            {liveActive && (
              <SessionRow
                isLive
                active={showLive}
                onClick={() => setSelectedId("__live__")}
                title="This session"
                meta={liveSessionPseudoMeta(liveTranscript.length)}
              />
            )}
            {sessions.map((s) => (
              <SessionRow
                key={s.id}
                meta={s}
                active={selectedId === s.id}
                onClick={() => setSelectedId(s.id)}
                onDelete={() => setDeleting(s)}
              />
            ))}
            {sessions.length === 0 && !liveActive && (
              <li className="px-3 py-6 text-xs leading-relaxed text-fgMuted">
                No sessions yet. Each capture is recorded here, with subtitles to download when it came from a file.
              </li>
            )}
          </ul>
        </aside>

        {/* ── Captions ─────────────────────────────────────── */}
        <section className="flex min-h-0 flex-col">
          <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-line px-4">
            <div className="flex min-w-0 items-center gap-2.5">
              {showLive ? (
                <>
                  {liveActive && <span aria-hidden className="h-2 w-2 rounded-full bg-rec rec-pulse" />}
                  <h2 className="text-sm font-semibold text-fg">{liveActive ? "This session, capturing" : "This page's captions"}</h2>
                </>
              ) : selectedMeta ? (
                <>
                  <h2 className="truncate text-sm font-semibold text-fg" title={selectedMeta.id}>{sessionLabel(selectedMeta)}</h2>
                  <span className="text-xs text-fgSubtle tabular">
                    {selectedMeta.final_count} captions{selectedMeta.elapsed_s > 0 ? `, ${durationStr(selectedMeta.elapsed_s)}` : ""}
                  </span>
                </>
              ) : (
                <h2 className="text-sm text-fgMuted">No session selected</h2>
              )}
            </div>
            <div className="flex gap-1">
              {!showLive && selectedMeta?.srt_url && (
                <Button asChild variant="ghost" size="xs">
                  <a href={selectedMeta.srt_url} download><Download className="h-3.5 w-3.5" /> Subtitles (.srt)</a>
                </Button>
              )}
              <Button variant="ghost" size="xs" onClick={copy} disabled={!rows.length}>
                <Copy className="h-3.5 w-3.5" /> Copy
              </Button>
              {showLive && (
                <Button variant="ghost" size="xs" onClick={() => setClearing(true)} disabled={!rows.length}>
                  <Trash2 className="h-3.5 w-3.5" /> Clear
                </Button>
              )}
            </div>
          </header>

          <div className="flex-1 overflow-y-auto px-5 py-4">
            {pastErr && <Notice tone="fault" icon={AlertCircle} className="mb-3">{pastErr}</Notice>}
            {!showLive && pastLoading && (
              <div className="grid gap-3 py-2">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-5" />)}</div>
            )}
            {!pastLoading && rows.length === 0 && (
              <EmptyState icon={ScrollText} title={showLive ? "No captions yet" : selectedMeta ? "Nothing was captioned in this session" : "Choose a session"} className="mt-6">
                {showLive
                  ? "Captions appear here as they are produced, newest first."
                  : selectedMeta ? "The session was opened and closed without a caption." : "Pick a session from the list."}
              </EmptyState>
            )}
            {rows.length > 0 && (
              <ol className="grid gap-0.5">
                {/* Newest first: the latest is never a scroll away. Copy keeps the spoken order. */}
                {rows.slice().reverse().map((e, idx) => {
                  const i = rows.length - 1 - idx;
                  const ts = new Date(e.ts).toLocaleTimeString("en-GB", { hour12: false });
                  const hasRules = e.rulesFired.length > 0 && e.raw && e.raw !== e.text;
                  return (
                    <li key={i} className="grid grid-cols-[64px_1fr] gap-4 rounded-md px-2 py-1.5 text-sm leading-relaxed hover:bg-elevated/50">
                      <span className="pt-px text-2xs text-fgSubtle tabular">{ts}</span>
                      <span className="text-fg">
                        {e.text}
                        {hasRules && (
                          <span
                            title={`Before the rules:\n${e.raw}\n\nRules applied:\n• ${e.rulesFired.join("\n• ")}`}
                            className="ml-2 inline-flex h-5 cursor-help items-center rounded bg-warn/12 px-1.5 align-middle text-2xs text-warn"
                          >
                            {e.rulesFired.length} rule{e.rulesFired.length === 1 ? "" : "s"}
                          </span>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title="Delete this session?"
        description={deleting ? `${sessionLabel(deleting)}. Its transcript and subtitle files are removed from this computer.` : undefined}
        confirmLabel="Delete session"
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await api.deleteSession(deleting.id);
            refresh();
            if (selectedId === deleting.id) setSelectedId(liveActive ? "__live__" : null);
            toast("Session deleted");
          } catch (e: any) {
            toast(`Not deleted: ${e?.message || e}`, "fault");
          }
        }}
      />
      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        title="Clear this page's list?"
        description="Only this page's view is cleared. The session's recording on disk is kept."
        confirmLabel="Clear"
        destructive={false}
        onConfirm={() => clearLive()}
      />
    </Screen>
  );
}

// ── Helpers ─────────────────────────────────────────────────────────

function SessionRow({
  meta, active, onClick, onDelete, isLive, title,
}: {
  meta: SessionMeta;
  active: boolean;
  onClick: () => void;
  onDelete?: () => void;
  isLive?: boolean;
  title?: string;
}) {
  return (
    <li>
      <div
        role="button"
        tabIndex={0}
        aria-current={active ? "true" : undefined}
        onClick={onClick}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick(); } }}
        className={cn(
          "group flex cursor-pointer items-start gap-2 rounded-md px-2.5 py-2 transition-colors duration-fast",
          "focus-visible:outline-none focus-visible:shadow-focus",
          active ? "bg-elevated shadow-raise" : "hover:bg-elevated/60",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 truncate text-sm font-medium text-fg">
            {isLive && <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-rec rec-pulse" />}
            {title || sessionLabel(meta)}
          </div>
          <div className="mt-0.5 truncate text-2xs text-fgSubtle tabular">
            {meta.final_count} captions
            {meta.source_lang && <>, {shortLang(meta.source_lang)} to {shortLang(meta.target_lang)}</>}
            {meta.elapsed_s > 0 && <>, {durationStr(meta.elapsed_s)}</>}
            {!isLive && meta.started_at && <>, {timeAgo(meta.started_at)}</>}
          </div>
        </div>
        {onDelete && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onDelete(); }}
            className="rounded p-1 text-fgSubtle opacity-0 transition-opacity hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
            aria-label="Delete this session"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </li>
  );
}

function sessionLabel(s: SessionMeta) {
  if (!s.started_at) return s.id;
  const d = new Date(s.started_at);
  return d.toLocaleString("en-GB", {
    weekday: "short", day: "2-digit", month: "short",
    hour: "2-digit", minute: "2-digit",
  });
}

function shortLang(code: string) {
  if (!code) return "?";
  return code.split("-")[0];
}

// A pretend SessionMeta for the in-memory "Live" entry. final_count is
// the running transcript length so the sidebar reflects the live
// caption count without a server fetch.
function liveSessionPseudoMeta(captionsSoFar: number): SessionMeta {
  return {
    id: "__live__",
    started_at: "",
    ended_at: "",
    source_lang: "",
    target_lang: "",
    audio_source: "",
    device: null,
    file: null,
    final_count: captionsSoFar,
    elapsed_s: 0,
    jsonl_url: "",
    srt_url: null,
    active: true,
    size_bytes: 0,
  };
}
