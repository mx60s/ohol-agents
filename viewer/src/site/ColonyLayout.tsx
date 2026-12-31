// West 89 has a public spectator feed. Keep the study dashboard and staff
// tools on their existing data source, out of the colony's navigation.
import type { ReactNode } from "react";
import { pageHref, west89 } from "../data/config.ts";
import { useWorldState } from "../data/index.ts";
import { formatDuration, statusDetail } from "../shared/index.ts";
import { Footer, NAV_ITEMS, SiteLayout, Wordmark } from "../theme/index.ts";

function WestStatus() {
  const w = useWorldState();
  const run = w.state?.run;
  const reason = statusDetail(run?.pauseReason);
  const status = w.connection === "offline" ? "OFFLINE" : !run ? "CONNECTING"
    : run.status === "paused" ? "PAUSE" : run.status === "halted" ? "ENDED"
    : run.status === "running" ? "LIVE" : "IDLE";
  return (
    <div className="runbar">
      <div className="in">
        <span className="conn" title={w.error?.message}>
          <span className={status === "LIVE" ? "live-dot" : "live-dot off"} />
          <b>{status}</b>
        </span>
        <span>West 89</span>
        {run?.round != null && <span>Round <b>{run.round.toLocaleString("en-US")}</b></span>}
        {run?.activeMs != null && <span>Play time <b>{formatDuration(run.activeMs)}</b></span>}
        {reason && <span>{reason}</span>}
      </div>
    </div>
  );
}

type Props = { active: "people" | "families" | "live"; children: ReactNode };

export function ColonyLayout({ active, children }: Props) {
  if (!west89) return <SiteLayout active={active}>{children}</SiteLayout>;
  return (
    <>
      <header className="site-top">
        <div className="in">
          <a className="wordmark-link" href={pageHref("home")}><Wordmark /></a>
          <nav className="navbar" aria-label="West 89">
            {NAV_ITEMS.filter(n => ["home", "people", "families"].includes(n.page)).map(n => (
              <a key={n.key} className={active === n.key ? "on" : undefined}
                aria-current={active === n.key ? "page" : undefined} href={pageHref(n.page)}>
                {n.page === "home" ? "Overview" : n.label}
              </a>
            ))}
          </nav>
          <a className="btn is-clay watch" href={pageHref("stream")}>▶ Watch the stream</a>
        </div>
      </header>
      <WestStatus />
      <main className="page">{children}</main>
      <Footer />
    </>
  );
}
