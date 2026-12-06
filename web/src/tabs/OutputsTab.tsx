import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Input, Select } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { EmptyState, Notice } from "@/components/ui/misc";
import { ConfirmDialog } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import { useStore } from "@/store";
import { api, apiErrorMessage } from "@/api";
import type { Feed } from "@/types";
import { Screen } from "@/screens/Screen";
import { Plus, Trash2, Pencil, Send, AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export function OutputsTab() {
  const feeds = useStore((s) => s.feeds);
  const [editing, setEditing] = useState<Partial<Feed> | null>(null);
  const [deleting, setDeleting] = useState<Feed | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const liveCount = feeds.filter((f) => f.enabled).length;
  const startable = feeds.some((f) => f.configured);

  const toggle = async (f: Feed) => {
    if (!f.configured) return;
    setErr(null);
    try { f.enabled ? await api.disableFeed(f.id) : await api.enableFeed(f.id); }
    catch (e) { setErr(apiErrorMessage(e)); }
  };

  return (
    <Screen
      title="Outputs"
      description="Each feed sends the captions to one YouTube live stream as closed captions. The switch on a feed starts and stops it."
      maxWidth="max-w-[860px]"
      actions={
        <>
          {startable && (liveCount > 0 ? (
            <Button variant="danger" size="sm" onClick={() => api.disableAllFeeds().catch((e) => setErr(apiErrorMessage(e)))}>Stop all feeds</Button>
          ) : (
            <Button variant="outline" size="sm" onClick={() => api.enableAllFeeds().catch((e) => setErr(apiErrorMessage(e)))}>Start all feeds</Button>
          ))}
          <Button variant="default" size="sm" onClick={() => setEditing({})}>
            <Plus className="h-4 w-4" /> Add feed
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        {err && <Notice tone="fault" icon={AlertCircle}>{err}</Notice>}
        {feeds.length > 0 && (
          <p className="text-sm text-fgMuted tabular">{liveCount} of {feeds.length} sending</p>
        )}
        {feeds.length === 0 && (
          <EmptyState
            icon={Send}
            title="No YouTube feeds"
            action={<Button variant="secondary" size="sm" onClick={() => setEditing({})}><Plus className="h-4 w-4" /> Add feed</Button>}
          >
            The hall and the stream already share the overlay. A feed adds YouTube's own closed captions, which viewers can switch on.
          </EmptyState>
        )}
        <ul className="grid gap-2">
          {feeds.map((f) => (
            <li
              key={f.id}
              className={cn(
                "flex items-center gap-4 rounded-lg border bg-surface px-4 py-3 shadow-raise transition-colors",
                f.enabled ? "border-success/30" : "border-line",
                !f.configured && "opacity-70",
              )}
            >
              <Switch
                checked={f.enabled}
                onCheckedChange={() => toggle(f)}
                disabled={!f.configured}
                aria-label={f.enabled ? `Stop ${f.label}` : `Start ${f.label}`}
                title={f.configured ? (f.enabled ? "Sending to YouTube" : "Not sending") : "Add a stream key first"}
              />
              <div className="grid min-w-0 flex-1 gap-0.5">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium text-fg">{f.label || "Unnamed feed"}</span>
                  <Badge variant="outline">{f.target_lang}</Badge>
                  {f.enabled && <Badge variant="success">Sending</Badge>}
                  {!f.configured && <Badge variant="warn">No stream key</Badge>}
                </div>
                <p className="text-xs text-fgMuted tabular">
                  {f.stream_key_tail ? `Key ending ${f.stream_key_tail}, ` : ""}{f.sent || 0} sent, {(f.advance_sec || 0).toFixed(1)} s ahead
                  {f.errors > 0 && <span className="text-danger">, {f.errors} error{f.errors === 1 ? "" : "s"}</span>}
                  {f.last_error && <span className="text-danger" title={f.last_error}>. Last: {f.last_error}</span>}
                </p>
              </div>
              <Button variant="ghost" size="iconSm" onClick={() => setEditing(f)} aria-label={`Edit ${f.label}`}>
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button variant="ghost" size="iconSm" onClick={() => setDeleting(f)} aria-label={`Delete ${f.label}`}>
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      </div>

      {/* `key` gives each edit a fresh dialog, so its state starts from the feed. */}
      {editing !== null && (
        <FeedEditDialog key={editing.id || "_new"} initial={editing} onClose={() => setEditing(null)} />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete “${deleting?.label || "this feed"}”?`}
        description="Its stream key is removed from this computer. The YouTube stream itself is not affected."
        confirmLabel="Delete feed"
        onConfirm={async () => {
          if (!deleting) return;
          try { await api.deleteFeed(deleting.id); toast("Feed deleted"); }
          catch (e) { setErr(apiErrorMessage(e)); }
        }}
      />
    </Screen>
  );
}

function FeedEditDialog({ initial, onClose }: { initial: Partial<Feed>; onClose: () => void }) {
  const sarvamLangs           = useStore((s) => s.sarvamLangs);
  const [label, setLabel]     = useState(initial.label || "");
  const [key, setKey]         = useState("");
  const [target, setTarget]   = useState(initial.target_lang || "en-IN");
  const [advance, setAdvance] = useState(String(initial.advance_sec ?? 1.5));
  const [error, setError]     = useState<string | null>(null);
  const [busy, setBusy]       = useState(false);

  const save = async () => {
    const body: Partial<Feed> & { stream_key?: string } = {
      label: label.trim() || "(unnamed)",
      target_lang: target,
      advance_sec: parseFloat(advance) || 1.5,
    };
    if (initial.id) body.id = initial.id;
    if (key.trim()) body.stream_key = key.trim();
    if (!initial.id && !body.stream_key) {
      setError("A new feed needs its stream key.");
      return;
    }
    setBusy(true);
    try { await api.saveFeed(body); toast(initial.id ? "Feed saved" : "Feed added"); onClose(); }
    catch (e) { setError(apiErrorMessage(e)); }
    finally { setBusy(false); }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[500px]">
        <DialogHeader>
          <DialogTitle>{initial.id ? "Edit feed" : "Add a YouTube feed"}</DialogTitle>
          <DialogDescription>
            One feed sends to one YouTube live stream. The key is in YouTube Studio, under the stream's
            closed-caption settings (post captions to URL).
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <Field id="feed-label" label="Name">
            <Input id="feed-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Main channel" autoFocus data-autofocus />
          </Field>
          <Field id="feed-key" label="Stream key" error={!initial.id && error ? error : null}
            hint={initial.stream_key_tail ? `Leave empty to keep the key ending ${initial.stream_key_tail}.` : undefined}>
            <Input
              id="feed-key" type="password" value={key} onChange={(e) => setKey(e.target.value)}
              autoComplete="off" spellCheck={false} className="font-mono text-[13px] placeholder:font-ui placeholder:text-sm"
              placeholder={initial.stream_key_tail ? "Paste to replace" : "Paste the caption stream key"}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field id="feed-lang" label="Caption language">
              <Select id="feed-lang" value={target} onChange={(e) => setTarget(e.target.value)}>
                {sarvamLangs.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
              </Select>
            </Field>
            <Field id="feed-adv" label="Send ahead by" hint="Seconds the captions are sent ahead, to meet the stream's own delay.">
              <Input id="feed-adv" type="number" step="0.5" min="0" max="30" className="tabular"
                value={advance} onChange={(e) => setAdvance(e.target.value)} />
            </Field>
          </div>
          {initial.id && error && <Notice tone="fault" icon={AlertCircle}>{error}</Notice>}
          <DialogFooter>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="default" type="submit" disabled={busy}>{initial.id ? "Save feed" : "Add feed"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
