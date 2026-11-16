// One life (agent.html?life=<lifeId>). PLACEHOLDER: the agent-page builder replaces the body; keep SiteLayout.
import { queryParam, useLife, useLifeLog, useLineages, useLives } from "../data/index.ts";
import { deathReasonText, displayName, formatAge, formatTrait, lineageName, lineageOrder, personalityText, PersonFigure } from "../shared/index.ts";
import { MockBadge, Panel, Pill, SiteLayout } from "../theme/index.ts";
import { mount } from "./mount.tsx";

function AgentPage() {
  const lives = useLives();
  // no ?life=: show the newest life so the placeholder has something on it
  const lifeId = queryParam("life") ?? lives.lives[0]?.lifeId ?? null;
  const { life, notFound, loading } = useLife(lifeId);
  const log = useLifeLog(lifeId, { pageSize: 20 });
  const lin = useLineages();
  const order = lineageOrder(lin.data?.lineages ?? []);
  const lineage = lin.data?.lineages.find((l) => l.lineageId === life?.lineageId);
  const dims = lives.traitDims;
  const p = life ? personalityText(life, dims) : null;
  return (
    <SiteLayout active="people">
      {notFound && <p>No life with id {lifeId}.</p>}
      {loading && !life && <p className="muted">Loading…</p>}
      {life && (
        <div className="grid">
          <div className="span-4 stack">
            <Panel title={<span className="ugc">{displayName(life.name)}</span>} variant="green">
              <div className="portrait-frame portrait-well" style={{ display: "grid" }}>
                <PersonFigure displayId={life.displayId} age={life.ageAtDeath ?? life.ageAtBirth ?? 20} female={life.female} lineageId={life.lineageId} livingLineageIds={order} traits={life.traits} traitDims={dims} size={220} dead={life.status === "dead"} />
              </div>
              <p>
                {lineageName(lineage)} family · gen {life.generation} ·{" "}
                {life.status === "dead" ? <Pill tone="dead">died at {formatAge(life.ageAtDeath)}, {deathReasonText(life.deathReason)}</Pill> : <Pill tone={life.status === "alive" ? "alive" : "warn"}>{life.status}</Pill>}
              </p>
              <p className="ugc">
                {p?.text}
              </p>
            </Panel>
          </div>
          <div className="span-8 stack">
            <Panel title="Traits" variant="pink" badge={<MockBadge />}>
              <table className="data">
                <tbody>
                  {dims.map((d) => (
                    <tr key={d}>
                      <td>{d}</td>
                      <td className="mono">{formatTrait(life.traits?.[d])}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
            <Panel title="Life log" variant="dark">
              {log.events.map((e) => (
                <div key={e.seq} className="ugc" style={{ fontSize: 13, padding: "3px 0", borderBottom: "1px solid var(--parchment-edge)" }}>
                  <b>{e.kind}</b> {e.text}
                </div>
              ))}
              {log.hasMore && (
                <button className="btn is-ghost" onClick={log.loadMore} disabled={log.loadingMore}>
                  Older
                </button>
              )}
            </Panel>
          </div>
        </div>
      )}
    </SiteLayout>
  );
}

mount(<AgentPage />);
