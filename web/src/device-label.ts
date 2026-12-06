// How an input device is named in a picker.
//
// The server's `name` is "<device> — <host API>", which a 300px select cuts
// mid-word ("MacBook Pro Microphone — Core Audio (" and nothing after). The
// option keeps the device's own name; the host API is added only where two
// inputs share a name (Windows lists one microphone once per host API) and is
// otherwise said beside the picker, muted, with the default marker.

import type { AudioDevice } from "@/types";

export type DeviceLabel = {
  /** What the option says. */
  option: string;
  /** The muted note beside the picker: host API, default, a refusal. */
  note: string;
  /** Everything, for a tooltip. */
  full: string;
};

/** The device's own name, from `deviceName` or by taking " — <api>" off `name`. */
export function baseName(d: AudioDevice): string {
  if (d.deviceName && d.deviceName.trim()) return d.deviceName.trim();
  const api = (d.hostApi || "").trim();
  const n = (d.name || "").trim();
  if (api && n.endsWith(` — ${api}`)) return n.slice(0, -(api.length + 3)).trim();
  return n;
}

export function deviceLabel(d: AudioDevice, all: AudioDevice[]): DeviceLabel {
  const name = baseName(d);
  const api = (d.hostApi || "").trim();
  const shared = all.filter((x) => baseName(x).toLowerCase() === name.toLowerCase()).length > 1;
  const option = [
    shared && api ? `${name} (${api})` : name,
    d.worksAt16k === false ? ", unavailable at 16 kHz" : "",
  ].join("");
  const noteParts: string[] = [];
  if (api) noteParts.push(api);
  if (d.default) noteParts.push("the system default input");
  if (d.worksAt16k === false) noteParts.push("refuses 16 kHz capture");
  const note = noteParts.join(", ");
  const full = [name, api ? `(${api})` : "", d.default ? ", system default" : ""].join(" ").replace(/\s+,/g, ",").trim();
  return { option, note: note ? note.charAt(0).toUpperCase() + note.slice(1) : "", full };
}
