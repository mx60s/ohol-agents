// Site home (index.html). PLACEHOLDER: the home-page agent replaces the body; keep SiteLayout.
import { useLineages, useLives, useNow, useWorldState, pageHref } from "../data/index.ts";
import { displayName, formatAge, lineageName, lineageOrder, PersonPortrait } from "../shared/index.ts";
import { Panel, SiteLayout, StatTile, StatTiles, Sticker } from "../theme/index.ts";
import { mount } from "./mount.tsx";

function Home() {
  const w = useWorldState();
  const { lives, traitDims } = useLives();
  const lin = useLineages();
  useNow();
  const order = lineageOrder(lin.data?.lineages ?? []);
  const living = lives.filter((l) => l.status === "alive");
  const s = w.state?.stats;
  return (
    <SiteLayout active="live">
      <div className="grid">
        <div className="span-8 stack">
          <Panel title="World status" bare>
            <StatTiles cols={4}>
              <StatTile tone="good" value={s?.alive ?? 0} suffix={`/ ${lives.length}`} label="Alive now" />
              <StatTile value={s?.totalBirths ?? 0} label="Births" />
              <StatTile tone="bad" value={s?.totalDeaths ?? 0} label="Deaths" />
              <StatTile value={s?.maxGeneration ?? 0} label="Deepest generation" />
            </StatTiles>
          </Panel>
          <Panel title="The people" variant="green" id="people">
            {living.length === 0 && <p className="muted">Nobody is alive right now.</p>}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
              {living.slice(0, 12).map((l) => (
                <a key={l.lifeId} href={pageHref("agent", { life: l.lifeId })} style={{ display: "flex", gap: 8, alignItems: "center", textDecoration: "none", color: "inherit" }}>
                  <span className="portrait-frame portrait-well">
                    <PersonPortrait displayId={l.displayId} age={l.ageAtBirth} female={l.female} lineageId={l.lineageId} livingLineageIds={order} traits={l.traits} traitDims={traitDims} size={56} />
                  </span>
                  <span className="ugc">
                    <b>{displayName(l.name)}</b>
                    <br />
                    gen {l.generation} · born {formatAge(l.ageAtBirth)}
                  </span>
                </a>
              ))}
            </div>
          </Panel>
        </div>
        <div className="span-4 stack">
          <Panel title="Families" variant="orange" id="families">
            {(lin.data?.lineages ?? []).slice(0, 8).map((l) => (
              <div key={l.lineageId} className="ugc" style={{ textDecoration: l.extinctAt != null ? "line-through" : undefined }}>
                <b>{lineageName(l)}</b> · {l.living} alive / {l.totalLives}
              </div>
            ))}
          </Panel>
          <div style={{ position: "relative", height: 100 }}>
            <Sticker>PLACE&shy;HOLDER</Sticker>
          </div>
        </div>
      </div>
    </SiteLayout>
  );
}

mount(<Home />);
