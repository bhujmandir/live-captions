// The origin vMix should load the overlay from: the engine's, not this page's.
//
// Under `pnpm dev` this page is Vite's (port 5199 or 5173) and the engine is
// elsewhere; behind the desktop shell or a plain browser the two are the same.
// A URL copied from the dev page used to carry the dev port, which vMix would
// load as nothing at all. /api/app reports the engine's port, so the overlay
// URL is built from this page's host with that port whenever they differ.

export function engineOrigin(
  loc: { protocol: string; hostname: string; port: string; origin: string },
  enginePort: number | null | undefined,
): string {
  if (!enginePort || !Number.isFinite(enginePort)) return loc.origin;
  const pagePort = loc.port ? Number(loc.port) : loc.protocol === "https:" ? 443 : 80;
  if (pagePort === enginePort) return loc.origin;
  const host = loc.hostname.includes(":") ? `[${loc.hostname}]` : loc.hostname;
  return `${loc.protocol}//${host}:${enginePort}`;
}
