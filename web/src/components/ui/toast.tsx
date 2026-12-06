import * as React from "react";
import { create } from "zustand";
import { Check, AlertCircle, Info, X } from "lucide-react";
import { cn } from "@/lib/utils";

// Small confirmations that leave on their own. Never a fault the operator must
// act on: those are banners that stay until the fault does.

type Toast = { id: number; tone: "ok" | "info" | "fault"; text: string };

const useToasts = create<{ list: Toast[]; push: (t: Omit<Toast, "id">) => void; drop: (id: number) => void }>((set) => ({
  list: [],
  push: (t) => set((st) => {
    const id = Date.now() + Math.random();
    return { list: [...st.list.slice(-2), { ...t, id }] };
  }),
  drop: (id) => set((st) => ({ list: st.list.filter((x) => x.id !== id) })),
}));

export function toast(text: string, tone: Toast["tone"] = "ok") {
  useToasts.getState().push({ text, tone });
}

export function Toaster() {
  const list = useToasts((s) => s.list);
  const drop = useToasts((s) => s.drop);
  return (
    <div aria-live="polite" className="pointer-events-none fixed bottom-12 right-4 z-[60] grid w-[340px] gap-2">
      {list.map((t) => <ToastItem key={t.id} t={t} onDone={() => drop(t.id)} />)}
    </div>
  );
}

function ToastItem({ t, onDone }: { t: Toast; onDone: () => void }) {
  React.useEffect(() => {
    const h = setTimeout(onDone, t.tone === "fault" ? 7000 : 3200);
    return () => clearTimeout(h);
  }, [onDone, t.tone]);
  const Icon = t.tone === "ok" ? Check : t.tone === "fault" ? AlertCircle : Info;
  return (
    <div className={cn(
      "pointer-events-auto flex items-start gap-2.5 rounded-lg bg-elevated px-3.5 py-2.5 text-sm text-fg shadow-float animate-rise-in",
    )}>
      <Icon className={cn("mt-0.5 h-4 w-4 shrink-0",
        t.tone === "ok" ? "text-success" : t.tone === "fault" ? "text-danger" : "text-info")} aria-hidden />
      <span className="flex-1">{t.text}</span>
      <button type="button" onClick={onDone} className="text-fgSubtle hover:text-fg" aria-label="Dismiss">
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
