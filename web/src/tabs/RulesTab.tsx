import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { EmptyState, Notice } from "@/components/ui/misc";
import { ConfirmDialog } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import { useStore } from "@/store";
import { api, apiErrorMessage } from "@/api";
import type { Rule } from "@/types";
import { Screen } from "@/screens/Screen";
import { Plus, Trash2, Pencil, Replace, AlertCircle, ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";

export function RulesTab() {
  const rules = useStore((s) => s.rules);
  const [editing, setEditing] = useState<Partial<Rule> | null>(null);
  const [deleting, setDeleting] = useState<Rule | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const enabledCount = rules.filter((r) => r.enabled).length;

  return (
    <Screen
      title="Word rules"
      description="Words replaced in the translated text before it reaches the overlay, YouTube and every other output. A change applies from the next caption."
      maxWidth="max-w-[860px]"
      actions={
        <Button variant="default" size="sm" onClick={() => setEditing({})}>
          <Plus className="h-4 w-4" /> Add rule
        </Button>
      }
    >
      <div className="grid gap-3">
        {err && <Notice tone="fault" icon={AlertCircle}>{err}</Notice>}
        {rules.length > 0 && <p className="text-sm text-fgMuted tabular">{enabledCount} of {rules.length} on</p>}
        {rules.length === 0 && (
          <EmptyState
            icon={Replace}
            title="No word rules"
            action={<Button variant="secondary" size="sm" onClick={() => setEditing({})}><Plus className="h-4 w-4" /> Add rule</Button>}
          >
            A rule fixes a word the translator keeps getting wrong, such as “story” for katha, everywhere at once.
          </EmptyState>
        )}
        {rules.length > 0 && (
          <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface shadow-raise">
            {rules.map((r) => (
              <li key={r.id} className={cn("flex items-center gap-4 px-4 py-2.5", !r.enabled && "text-fgMuted")}>
                <Switch
                  checked={r.enabled}
                  onCheckedChange={(v) => api.saveRule({ id: r.id, enabled: v }).catch((e) => setErr(apiErrorMessage(e)))}
                  aria-label={`${r.enabled ? "Turn off" : "Turn on"} the rule for ${r.pattern}`}
                />
                <div className={cn("flex min-w-0 flex-1 items-center gap-2.5 font-mono text-[13px]", !r.enabled && "opacity-60")}>
                  <span className="truncate text-fg">{r.pattern}</span>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-fgSubtle" aria-label="becomes" />
                  <span className={cn("truncate", r.is_exclusion ? "text-warn" : "text-fg")}>{r.replacement}</span>
                </div>
                <div className="flex items-center gap-1">
                  {r.is_exclusion && <Badge variant="warn">Hidden</Badge>}
                  {r.regex && <Badge variant="outline">Pattern</Badge>}
                  {r.error && (
                    <Badge variant="danger" title={r.error}>
                      <AlertCircle className="h-3 w-3" aria-hidden /> Error
                    </Badge>
                  )}
                </div>
                <Button variant="ghost" size="iconSm" onClick={() => setEditing(r)} aria-label={`Edit the rule for ${r.pattern}`}>
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
                <Button variant="ghost" size="iconSm" onClick={() => setDeleting(r)} aria-label={`Delete the rule for ${r.pattern}`}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {editing !== null && (
        <RuleEditDialog key={editing.id || "_new"} initial={editing} onClose={() => setEditing(null)} />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete the rule for “${deleting?.pattern ?? ""}”?`}
        description="Captions from the next line on are no longer changed by it."
        confirmLabel="Delete rule"
        onConfirm={async () => {
          if (!deleting) return;
          try { await api.deleteRule(deleting.id); toast("Rule deleted"); }
          catch (e) { setErr(apiErrorMessage(e)); }
        }}
      />
    </Screen>
  );
}

function RuleEditDialog({ initial, onClose }: { initial: Partial<Rule>; onClose: () => void }) {
  const [pattern, setPattern]    = useState(initial.pattern || "");
  const [replacement, setReplacement] = useState(initial.replacement || "");
  const [regex, setRegex]        = useState(!!initial.regex);
  const [exclusion, setExclusion] = useState(!!initial.is_exclusion);
  const [error, setError]        = useState<string | null>(null);
  const [busy, setBusy]          = useState(false);

  const save = async () => {
    if (!pattern.trim()) { setError("Enter the word or phrase to match."); return; }
    setBusy(true);
    try {
      await api.saveRule({
        id: initial.id,
        pattern: pattern.trim(),
        replacement: exclusion ? "…" : replacement,
        regex,
        enabled: initial.enabled !== false,
      });
      toast(initial.id ? "Rule saved" : "Rule added");
      onClose();
    } catch (e) { setError(apiErrorMessage(e)); }
    finally { setBusy(false); }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{initial.id ? "Edit rule" : "Add a word rule"}</DialogTitle>
          <DialogDescription>
            Whole words only, so “story” leaves “history” alone. Phrases work too, and a longer phrase wins over a shorter one.
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <Field id="rule-pat" label="Match" error={error}>
            <Input id="rule-pat" value={pattern} onChange={(e) => { setPattern(e.target.value); setError(null); }}
              placeholder="story" className="font-mono text-[13px]" autoFocus data-autofocus />
          </Field>
          <Field id="rule-rep" label="Replace with">
            <Input id="rule-rep" value={exclusion ? "…" : replacement} onChange={(e) => setReplacement(e.target.value)}
              disabled={exclusion} placeholder="katha" className="font-mono text-[13px]" />
          </Field>
          <div className="grid gap-3">
            <label className="flex cursor-pointer items-start gap-3">
              <Switch checked={exclusion} onCheckedChange={(v) => { setExclusion(v); if (v) setReplacement("…"); }} className="mt-0.5" />
              <span className="grid gap-0.5">
                <span className="text-sm text-fg">Hide the word</span>
                <span className="text-xs text-fgMuted">Shown as “…” instead.</span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-3">
              <Switch checked={regex} onCheckedChange={setRegex} className="mt-0.5" />
              <span className="grid gap-0.5">
                <span className="text-sm text-fg">Match as a pattern</span>
                <span className="text-xs text-fgMuted">A regular expression, for variations of a word.</span>
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="default" type="submit" disabled={busy}>{initial.id ? "Save rule" : "Add rule"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
