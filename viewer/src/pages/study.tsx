// The study page (study.html). PLACEHOLDER: the study-page builder replaces the body; keep SiteLayout.
import { useDeaths, useLineages, useLives, useStory } from "../data/index.ts";
import { formatCount } from "../shared/index.ts";
import { Panel, SiteLayout, StatTile, StatTiles } from "../theme/index.ts";
import { mount } from "./mount.tsx";

function Study() {
  const lives = useLives();
  const lin = useLineages();
  const deaths = useDeaths(200);
  const story = useStory();
  return (
    <SiteLayout active="study">
      <div className="page-title">
        <h1>The study</h1>
        <span className="crumbs">placeholder</span>
      </div>
      <div className="grid">
        <div className="span-8 stack">
          <Panel title="Data so far" variant="navy" bare>
            <StatTiles cols={4}>
              <StatTile value={formatCount(lives.lives.length)} label="Lives" />
              <StatTile value={formatCount(lin.data?.lineages.length ?? 0)} label="Families" />
              <StatTile value={formatCount(deaths.data?.deaths.length ?? 0)} label="Deaths" />
              <StatTile value={lives.traitDims.length} label="Trait dims" detail={lives.traitDims.join(", ")} />
            </StatTiles>
          </Panel>
        </div>
        <div className="span-4 stack" id="about">
          <Panel title="The story so far" variant="yellow">
            <p className="news ugc">{story.current?.text ?? "No story yet."}</p>
          </Panel>
        </div>
      </div>
    </SiteLayout>
  );
}

mount(<Study />);
