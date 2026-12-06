// The operator page's colour theme: follow the OS unless the operator chose.
//
// Operator-only. The overlay never imports this; its look is set by its URL
// and inline styles, and must not change with anybody's desktop theme.

import { readStored, writeStored } from "./env";
import { syncTitleBarTheme } from "./desktop";

export type ThemeChoice = "system" | "dark" | "light";
const KEY = "captions-theme";

export function readThemeChoice(): ThemeChoice {
  const v = readStored(KEY);
  return v === "dark" || v === "light" ? v : "system";
}

/** The theme actually shown, given the choice and what the OS prefers. */
export function resolveTheme(choice: ThemeChoice, osPrefersLight: boolean): "dark" | "light" {
  if (choice === "system") return osPrefersLight ? "light" : "dark";
  return choice;
}

function osPrefersLight(): boolean {
  try {
    return typeof window !== "undefined"
      && !!window.matchMedia
      && window.matchMedia("(prefers-color-scheme: light)").matches;
  } catch {
    return false;
  }
}

function apply(theme: "dark" | "light") {
  const root = document.documentElement;
  root.classList.toggle("light", theme === "light");
  root.classList.toggle("dark", theme === "dark");
}

let current: ThemeChoice = "system";
const listeners = new Set<(c: ThemeChoice) => void>();

/** Apply the stored choice and keep following the OS while it is "system". */
export function startTheme(): () => void {
  current = readThemeChoice();
  apply(resolveTheme(current, osPrefersLight()));
  // Only a choice this page actually has. With none stored (a fresh origin
  // after a port fallback, on a shell that keeps no UI state) the shell's own
  // remembered theme stands, rather than being reset to "system" from here.
  if (readStored(KEY) !== null) syncTitleBarTheme(current);
  let mq: MediaQueryList | null = null;
  try { mq = window.matchMedia("(prefers-color-scheme: light)"); } catch { mq = null; }
  const onChange = () => apply(resolveTheme(current, osPrefersLight()));
  mq?.addEventListener?.("change", onChange);
  return () => mq?.removeEventListener?.("change", onChange);
}

export function setThemeChoice(choice: ThemeChoice) {
  current = choice;
  writeStored(KEY, choice);
  apply(resolveTheme(choice, osPrefersLight()));
  syncTitleBarTheme(choice);
  listeners.forEach((l) => l(choice));
}

export function getThemeChoice(): ThemeChoice { return current; }

export function onThemeChoice(cb: (c: ThemeChoice) => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/**
 * Text-safe shades of the server's accent, for each theme.
 *
 * ACCENT_COLOR is a fill colour. Used as text it can vanish: saffron on white
 * is under 2:1. So text and icons in the accent use a lighter shade on dark and
 * a darker one on light, and text ON the accent is dark or white by lightness.
 */
export function accentShades(hsl: string): { inkDark: string; inkLight: string; onAccent: string } | null {
  const m = /^\s*(-?[\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%\s*$/.exec(hsl || "");
  if (!m) return null;
  const h = Number(m[1]), s = Number(m[2]), l = Number(m[3]);
  if (![h, s, l].every(Number.isFinite)) return null;
  const clamp = (v: number) => Math.max(0, Math.min(100, v));
  const round = (v: number) => Math.round(v * 10) / 10;
  return {
    inkDark:  `${round(h)} ${round(s)}% ${round(clamp(Math.max(l, 62)))}%`,
    inkLight: `${round(h)} ${round(s)}% ${round(clamp(Math.min(l, 36)))}%`,
    // Whichever of near-black or white contrasts more with the fill.
    onAccent: relativeLuminance(h, s, l) > 0.18 ? "28 60% 9%" : "0 0% 100%",
  };
}

/** Write the accent's text shades onto the document. */
export function applyAccentShades(hsl: string) {
  const sh = accentShades(hsl);
  if (!sh) return;
  const st = document.documentElement.style;
  st.setProperty("--accent-ink-d", sh.inkDark);
  st.setProperty("--accent-ink-l", sh.inkLight);
  st.setProperty("--accent-fg-x", sh.onAccent);
}

function relativeLuminance(h: number, s: number, l: number): number {
  const S = s / 100, L = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = S * Math.min(L, 1 - L);
  const f = (n: number) => L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(f(0)) + 0.7152 * lin(f(8)) + 0.0722 * lin(f(4));
}
