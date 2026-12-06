import { useCallback, useEffect, useState } from "react";
import { api } from "@/api";
import { useStore } from "@/store";
import type { AudioDevice } from "@/types";
import { pickDevice, rememberDevice, readRememberedDevice, type RememberedDevice } from "@/device-pick";
import { readStored, writeStored } from "@/env";

// The chosen device by name and host API (see device-pick.ts). An older page
// kept its number under "captions-device-id"; that key is dropped unread.
export const DEVICE_KEY = "captions-device";
const OLD_DEVICE_ID_KEY = "captions-device-id";

/** Today's input list, and the operator's choice from it, remembered by name. */
export function useDevices() {
  const audioDevice = useStore((s) => s.audioDevice);
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>("");
  const [missing, setMissing] = useState<RememberedDevice | null>(null);

  const refresh = useCallback(() => {
    api.listDevices().then((d) => {
      const list = d.devices || [];
      setDevices(list);
      setError(null);
      try { localStorage.removeItem(OLD_DEVICE_ID_KEY); } catch { /* storage refused */ }
      const remembered = readRememberedDevice(readStored(DEVICE_KEY));
      const pick = pickDevice(list, remembered, audioDevice);
      setSelected(pick.id);
      setMissing(pick.missing);
    }).catch((e) => setError(String(e?.message || e))).finally(() => setLoaded(true));
  }, [audioDevice]);

  useEffect(() => { refresh(); }, [refresh]);

  const remember = useCallback((id: string) => {
    const d = devices.find((x) => String(x.id) === id);
    if (d) writeStored(DEVICE_KEY, rememberDevice(d));
  }, [devices]);

  const choose = useCallback((id: string) => {
    setSelected(id);
    setMissing(null);
    remember(id);
  }, [remember]);

  return { devices, loaded, error, selected, missing, choose, remember, refresh };
}
