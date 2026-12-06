import type { Config } from "tailwindcss";

// The operator UI's design tokens. Every value is a CSS variable defined in
// src/index.css, so the dark and light themes swap by changing variables, and
// the server's ACCENT_COLOR replaces `--accent` at runtime.
//
// The overlay does not use any of this: it lays itself out with inline styles
// so that vMix's Chromium 51 renders exactly what it always has.

const c = (v: string) => `hsl(var(${v}) / <alpha-value>)`;

export default {
  darkMode: ["class"],
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg:        c("--bg"),
        surface:   c("--surface"),
        elevated:  c("--elevated"),
        sunken:    c("--sunken"),
        border:    c("--border"),
        line:      c("--line"),
        muted:     c("--muted"),
        fg:        c("--fg"),
        fgMuted:   c("--fg-muted"),
        fgSubtle:  c("--fg-subtle"),
        accent:    c("--accent"),
        accentFg:  c("--accent-fg"),
        accentInk: c("--accent-ink"),
        rec:       c("--rec"),
        success:   c("--success"),
        warn:      c("--warn"),
        danger:    c("--danger"),
        info:      c("--info"),
      },
      fontFamily: {
        // `sans` is the stack it always was, because Tailwind's preflight puts
        // it on <html> and the overlay inherits it: vMix's Chromium 51 must
        // see the same fonts it did. The operator's typeface is `ui`, set on
        // `.app-root` (index.css), and its files load only with OperatorApp.
        sans: ["-apple-system", "BlinkMacSystemFont", "Segoe UI", "system-ui", "sans-serif"],
        ui:   ["'Instrument Sans Variable'", "-apple-system", "BlinkMacSystemFont", "'Segoe UI'", "system-ui", "sans-serif"],
        mono: ["'JetBrains Mono Variable'", "JetBrains Mono", "SF Mono", "Menlo", "Consolas", "monospace"],
      },
      // A 1.125 scale anchored on 13.5px body text: dense enough for a desk
      // tool, large enough to read from arm's length in a dim room.
      fontSize: {
        "2xs": ["11px",   { lineHeight: "15px" }],
        xs:    ["12px",   { lineHeight: "17px" }],
        sm:    ["13.5px", { lineHeight: "20px" }],
        base:  ["15px",   { lineHeight: "22px" }],
        lg:    ["17px",   { lineHeight: "24px", letterSpacing: "-0.01em" }],
        xl:    ["21px",   { lineHeight: "28px", letterSpacing: "-0.015em" }],
        "2xl": ["27px",   { lineHeight: "34px", letterSpacing: "-0.02em" }],
        "3xl": ["34px",   { lineHeight: "40px", letterSpacing: "-0.025em" }],
      },
      // Finer steps than Tailwind's default, for tints on the dark surfaces.
      opacity: {
        "4": "0.04", "6": "0.06", "8": "0.08", "12": "0.12", "14": "0.14", "16": "0.16",
        "18": "0.18", "22": "0.22", "28": "0.28", "35": "0.35", "45": "0.45", "55": "0.55",
        "65": "0.65", "85": "0.85",
      },
      borderRadius: {
        sm: "5px",
        DEFAULT: "7px",
        md: "8px",
        lg: "11px",
        xl: "15px",
      },
      boxShadow: {
        // Elevation by light, not by blur: a hairline inner highlight and one
        // tight, low shadow. Floating layers get a softer, wider one.
        raise:  "inset 0 1px 0 0 hsl(var(--highlight) / 0.06), 0 1px 2px 0 hsl(var(--shade) / 0.25)",
        float:  "0 0 0 1px hsl(var(--line) / 0.9), 0 12px 32px -8px hsl(var(--shade) / 0.45), 0 2px 6px -2px hsl(var(--shade) / 0.3)",
        focus:  "0 0 0 2px hsl(var(--bg)), 0 0 0 4px hsl(var(--accent) / 0.55)",
      },
      transitionTimingFunction: {
        out: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      },
      transitionDuration: {
        fast: "120ms",
        base: "180ms",
        slow: "260ms",
      },
      keyframes: {
        "fade-in":  { from: { opacity: "0" }, to: { opacity: "1" } },
        "rise-in":  { from: { opacity: "0", transform: "translateY(6px)" }, to: { opacity: "1", transform: "none" } },
        "sheet-in": { from: { opacity: "0", transform: "translateY(10px) scale(0.985)" }, to: { opacity: "1", transform: "none" } },
        breathe:    { "0%, 100%": { opacity: "1" }, "50%": { opacity: "0.45" } },
        shimmer:    { from: { backgroundPosition: "-200% 0" }, to: { backgroundPosition: "200% 0" } },
      },
      animation: {
        "fade-in":  "fade-in 180ms cubic-bezier(0.2,0.8,0.2,1) both",
        "rise-in":  "rise-in 260ms cubic-bezier(0.2,0.8,0.2,1) both",
        "sheet-in": "sheet-in 220ms cubic-bezier(0.2,0.8,0.2,1) both",
        breathe:    "breathe 2.4s ease-in-out infinite",
        shimmer:    "shimmer 1.6s linear infinite",
      },
    },
  },
  plugins: [],
} satisfies Config;
