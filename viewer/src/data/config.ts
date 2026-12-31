// Where the site's data comes from. Resolved once per page load.
//
//   ?fixture=<name>          serve viewer/fixtures/<name>/*.json (no API calls at all)
//   ?west=89                 read-only West 89 spectator data
//   ?api=<url>               live agents service at <url>
//   VITE_API_URL=<url>       build-time default (same as the dashboard's api.ts)
//   VITE_API_URL=same-origin the site is served by the agents service itself
//   VITE_API_URL=fixture:<name>  build-time fixture default
// Fallback: http://localhost:8787.
//
// "replay" / "mock" values (dashboard-only modes) are ignored here and fall back to localhost.

declare const __WEST_SITE_VERSION__: string;
const WEST_89 = "https://mmcr-paper--ohol-west89-spectator-view.us-east.modal.run";

export type DataMode = { kind: "http"; base: string } | { kind: "fixture"; name: string };

export function resolveDataMode(search: string, envUrl: string | undefined): DataMode {
  const q = new URLSearchParams(search);
  const fixture = q.get("fixture")?.trim();
  if (fixture) return { kind: "fixture", name: fixture };
  const raw = (q.get("api") ?? (q.get("west") === "89" ? WEST_89 : envUrl) ?? "").trim();
  if (raw.startsWith("fixture:")) return { kind: "fixture", name: raw.slice("fixture:".length) };
  if (raw === "same-origin") return { kind: "http", base: "" };
  if (/^https?:\/\//i.test(raw)) return { kind: "http", base: raw.replace(/\/+$/, "") };
  return { kind: "http", base: "http://localhost:8787" };
}

const search = typeof window !== "undefined" ? window.location.search : "";
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;

// A spectator stream can use a read-only service independently of the dashboard.
const source = typeof document === "undefined" ? undefined : document.body?.dataset.source;
export const dataMode: DataMode = resolveDataMode(search, source ?? env?.VITE_API_URL);

export const west89 = dataMode.kind === "http" && dataMode.base === WEST_89;

/** Query params that select the data source; carried over on every internal link. */
const CARRY = ["fixture", "api"] as const;

export type SitePage = "home" | "stream" | "agent" | "study" | "replay" | "people" | "families" | "tech" | "about" | "agents";
const FILES: Record<SitePage, string> = {
  home: "index.html",
  stream: "stream.html",
  agent: "agent.html",
  study: "study.html",
  replay: "replay.html",
  people: "people.html",
  families: "families.html",
  tech: "tech.html",
  about: "about.html",
  agents: "agents.html",
};

/**
 * Relative link to another page of the static site, keeping ?fixture= / ?api=.
 *   pageHref("agent", { life: lifeId })  ->  "agent.html?fixture=live1&life=..."
 *   pageHref("home", {}, "families")      ->  "index.html#families"
 */
export function pageHref(page: SitePage, params: Record<string, string | number | null | undefined> = {}, hash?: string): string {
  const cur = new URLSearchParams(search);
  const out = new URLSearchParams();
  for (const k of CARRY) {
    const v = cur.get(k);
    if (v) out.set(k, v);
  }
  if (west89) {
    if (!out.has("api")) out.set("west", "89");
    if (typeof __WEST_SITE_VERSION__ !== "undefined") out.set("v", __WEST_SITE_VERSION__);
  }
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") out.set(k, String(v));
  const qs = out.toString();
  return `${FILES[page]}${qs ? `?${qs}` : ""}${hash ? `#${hash}` : ""}`;
}

/** Read a query param of the current page (e.g. "life" on agent.html). */
export function queryParam(name: string): string | null {
  return new URLSearchParams(search).get(name);
}
