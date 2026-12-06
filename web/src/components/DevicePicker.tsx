import type { AudioDevice } from "@/types";
import { deviceLabel } from "@/device-label";
import { Select } from "@/components/ui/input";

/**
 * The input picker: options named by the device, the full name on hover, and
 * the host API and default marker as a muted note under it.
 */
export function DevicePicker({
  id, devices, loaded, selected, onChoose, disabled, ariaLabel,
}: {
  id?: string;
  devices: AudioDevice[];
  loaded: boolean;
  selected: string;
  onChoose: (id: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const chosen = devices.find((d) => String(d.id) === selected);
  const label = chosen ? deviceLabel(chosen, devices) : null;
  return (
    <div className="grid gap-1">
      <Select
        id={id}
        aria-label={ariaLabel}
        aria-describedby={label?.note && id ? `${id}-note` : undefined}
        value={selected}
        onChange={(e) => onChoose(e.target.value)}
        disabled={disabled}
        title={label?.full}
        className="truncate"
      >
        {devices.length === 0 && <option value="">{loaded ? "No inputs found" : "Looking for inputs"}</option>}
        {devices.length > 0 && !selected && <option value="" disabled>Choose an input</option>}
        {devices.map((d) => {
          const l = deviceLabel(d, devices);
          return <option key={d.id} value={d.id} disabled={d.worksAt16k === false} title={l.full}>{l.option}</option>;
        })}
      </Select>
      {label?.note && <p id={id ? `${id}-note` : undefined} className="truncate text-2xs text-fgSubtle">{label.note}</p>}
    </div>
  );
}
