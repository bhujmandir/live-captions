import { desktop, chromeInsets } from "@/desktop";

/** Platform and inset for the window chrome, read once: neither changes. */
export const DESKTOP = desktop();
export const PLATFORM = DESKTOP?.platform ?? null;
export const INSETS = chromeInsets(PLATFORM);
