import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { api, apiErrorMessage } from "@/api";
import type { BackgroundEntry } from "@/types";
import { backgroundUrl } from "@/settings";
import { ImagePlus, Loader2, X } from "lucide-react";
import { cn } from "@/lib/utils";

// The background picture library: pictures uploaded once and chosen by any
// profile (the hall background) or by the desk alone (the stage backdrop).
//
// One copy of the list for the whole page, so a picture uploaded in one
// picker appears in the other without a refetch.

type LibraryState = {
  list: BackgroundEntry[] | null;
  error: string | null;
  load: () => Promise<void>;
  add: (e: BackgroundEntry) => void;
  drop: (name: string) => void;
};

export const useBackgrounds = create<LibraryState>((set, get) => ({
  list: null,
  error: null,
  load: async () => {
    try {
      const r = await api.listBackgrounds();
      set({ list: Array.isArray(r.backgrounds) ? r.backgrounds : [], error: null });
    } catch (e) {
      set({ error: apiErrorMessage(e), list: get().list ?? [] });
    }
  },
  add: (e) => set((st) => ({ list: [e, ...(st.list ?? []).filter((x) => x.name !== e.name)] })),
  drop: (name) => set((st) => ({ list: (st.list ?? []).filter((x) => x.name !== name) })),
}));

const ACCEPT = "image/png,image/jpeg,image/webp";

/**
 * A grid of the library's pictures, plus an upload tile. Picking one calls
 * `onChange(name)`; picking the selected one again leaves it selected.
 */
export function BackgroundLibrary({
  value, onChange, columns = 3,
}: {
  value: string;
  onChange: (name: string) => void;
  columns?: number;
}) {
  const list  = useBackgrounds((s) => s.list);
  const error = useBackgrounds((s) => s.error);
  const load  = useBackgrounds((s) => s.load);
  const add   = useBackgrounds((s) => s.add);
  const drop  = useBackgrounds((s) => s.drop);
  const input = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => { if (list === null) load(); }, [list, load]);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setNote(null);
    try {
      const entry = await api.uploadBackground(file);
      add(entry);
      onChange(entry.name);
    } catch (e) {
      setNote({ text: apiErrorMessage(e), error: true });
    } finally {
      setUploading(false);
      if (input.current) input.current.value = "";
    }
  };

  const remove = async (name: string) => {
    setNote(null);
    try {
      await api.deleteBackground(name);
      drop(name);
    } catch (e) {
      setNote({ text: apiErrorMessage(e), error: true });
    }
  };

  return (
    <div className="grid gap-2">
      <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        <button
          type="button"
          onClick={() => input.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => { e.preventDefault(); setDragOver(false); upload(e.dataTransfer.files?.[0]); }}
          disabled={uploading}
          className={cn(
            "grid aspect-video place-items-center rounded-md border border-dashed border-border text-fgSubtle transition-colors",
            "hover:border-accent/60 hover:text-fg focus-visible:outline-none focus-visible:shadow-focus",
            dragOver && "border-accent bg-accent/10 text-fg",
          )}
          aria-label="Upload a picture"
          title="Upload a PNG, JPEG or WebP (or drop one here). 1920×1080 is what the overlay draws."
        >
          {uploading
            ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            : <span className="grid justify-items-center gap-0.5 text-2xs"><ImagePlus className="h-4 w-4" aria-hidden />Upload</span>}
        </button>
        {(list ?? []).map((b) => (
          <Thumb
            key={b.name}
            entry={b}
            selected={b.name === value}
            onPick={() => onChange(b.name)}
            onRemove={() => remove(b.name)}
          />
        ))}
      </div>
      <input ref={input} type="file" accept={ACCEPT} className="hidden" onChange={(e) => upload(e.target.files?.[0])} />
      {note && <p className={cn("text-xs", note.error ? "text-danger" : "text-fgMuted")}>{note.text}</p>}
      {error && !note && <p className="text-xs text-danger">Could not load the pictures: {error}</p>}
    </div>
  );
}

function Thumb({ entry, selected, onPick, onRemove }: {
  entry: BackgroundEntry; selected: boolean; onPick: () => void; onRemove: () => void;
}) {
  // Smaller than the frame it fills means it is stretched on the hall screen.
  const [lowRes, setLowRes] = useState(false);
  return (
    <div className="group relative">
      <button
        type="button"
        onClick={onPick}
        aria-pressed={selected}
        aria-label={`Use this picture${lowRes ? " (low resolution)" : ""}`}
        className={cn(
          "block aspect-video w-full overflow-hidden rounded-md bg-sunken ring-1 ring-line transition-shadow",
          "focus-visible:outline-none focus-visible:shadow-focus",
          selected && "ring-2 ring-accent",
        )}
      >
        <img
          src={backgroundUrl(entry.name)}
          alt=""
          className="h-full w-full object-cover"
          draggable={false}
          onLoad={(e) => {
            const img = e.currentTarget;
            setLowRes(img.naturalWidth < 1280 || img.naturalHeight < 720);
          }}
        />
      </button>
      {lowRes && (
        <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/70 px-1 text-[9px] font-medium text-warn"
          title="Smaller than 1280×720: it will look soft on the hall screen">
          Low-res
        </span>
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label="Remove this picture from the library"
        title="Remove from the library"
        className="absolute right-1 top-1 hidden h-5 w-5 place-items-center rounded bg-black/70 text-white hover:bg-danger group-hover:grid focus-visible:grid"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}
