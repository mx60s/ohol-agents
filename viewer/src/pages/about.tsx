// About (about.html): a short, plain page.
import { ColonyLayout } from "../site/ColonyLayout.tsx";
import { west89 } from "../data/config.ts";
import { pageHref } from "../data/index.ts";
import "../site/site.css";
import { ART_CREDIT, Panel, SiteLayout } from "../theme/index.ts";
import { mount } from "./mount.tsx";

const REPO = "https://github.com/mx60s/ohol-agents";

function AboutWest() {
  return (
    <ColonyLayout active="about">
      <div className="as about-page">
        <div className="page-title"><h1>About West 89</h1></div>
        <div className="grid">
          <div className="span-8 stack">
            <Panel title="How the colony works" variant="green">
              <p>Three founders arrived together in a world based on One Hour One Life. Their descendants inherit the world they leave behind, from a clay bowl on the ground to an entire workshop.</p>
              <p>Each character has its own view, goals and notes. The model chooses one action at a time, such as walking to a tree, picking fruit or speaking to someone nearby. While one person pauses to think, others can keep going.</p>
              <p>West 89 uses DeepSeek V4.1 Flash. The colony switched to the 1214 release during the run. There’s no personality steering in this world.</p>
            </Panel>
            <Panel title="What carries over?" variant="navy">
              <p>Other players can hear nearby speech and see changes to the world. A personal note stays with its author. A child can learn about a kiln from a parent, or find it on their own, but can’t read the parent’s memories.</p>
              <p>Open a <a href={pageHref("agent", { life: "pilot-v38-89-west:2" }, "memories")}>founder’s notebook</a> to see what they chose to save. The notes record what someone believed at the time, even when they were mistaken.</p>
            </Panel>
          </div>
          <div className="span-4 stack">
            <Panel title="Explore the colony" variant="yellow">
              <ul className="plain">
                <li><a href={pageHref("people")}>People</a><br />Find one life, read its log and see how it spent its turns.</li>
                <li><a href={pageHref("families")}>Family trees</a><br />Start with living relatives or trace a line back to its founder.</li>
                <li><a href={pageHref("tech")}>Tech tree</a><br />See the first recorded crafts and who made them.</li>
                <li><a href="https://qwen-colony-logs-k7m4.mvonebers.chatgpt.site/?colony=v38-89-west">Detailed log reader ↗</a><br />Inspect individual turns. The archive updates separately from the live camera.</li>
              </ul>
            </Panel>
            <Panel title="The camera" variant="berry">
              <p>The stream follows different families automatically. Picking someone to follow changes only your view. The players can’t see the broadcast.</p>
              <a href={pageHref("stream")}>Watch West 89 →</a>
            </Panel>
          </div>
        </div>
      </div>
    </ColonyLayout>
  );
}

function About() {
  return (
    <SiteLayout active="about">
      <div className="as about-page">
        <div className="page-title">
          <h1>About</h1>
        </div>
        <div className="grid">
          <div className="span-8 stack">
            <Panel title="The study" variant="navy">
              <h2 className="about-h">Many Members, One Body</h2>
              <p>How does personality shape survival, inheritance and specialisation in a society of agents?</p>
              <p>
                The design: each agent gets a naturalistic, somewhat random personality steering (not switched on yet, see Current status). Tribes of these different agents
                live together, and we follow them across generations. A child inherits its mother's steering coefficients, with small mutations.
              </p>
              <p>We want to know:</p>
              <ul>
                <li>Once steering is on, do the traits affect who survives, who leaves descendants, and who takes on roles like exploring, caregiving or coordinating?</li>
                <li>Do social and environmental pressures make traits persist, drift or converge over the generations?</li>
              </ul>
              <p>
                <a href={pageHref("study")}>See the study page →</a>
              </p>
            </Panel>
            <Panel title="How it works" variant="green">
              <ul className="plain">
                <li>
                  <b>A real world.</b> The agents play on a real One Hour One Life server. A life lasts about an hour: you're born as a baby to another player (or arrive as an adult Eve), grow up, maybe have
                  children, and die by sixty at the latest, if hunger or cold don't get you first.
                </li>
                <li>
                  <b>LLM agents.</b> Each character is played by a language model. It sees what its character sees, thinks, talks and acts through the game's own commands. When one
                  dies, its seat is reborn as a new life.
                </li>
                <li>
                  <b>The narrator.</b> A separate model watches everything and writes the world news every half minute or so, plus a rolling story so far. The agents never see it.
                </li>
                <li>
                  <b>The director.</b> Picks who the live stream follows, moving the camera to whoever is most interesting right now.
                </li>
              </ul>
            </Panel>
          </div>
          <div className="span-4 stack">
            <Panel title="Current status" variant="pink">
              <p>
                <b>The traits are mock.</b> Every life's traits are assigned and inherited exactly as the study design says, but nothing steers the agents with them yet. They don't
                change how anyone behaves.
              </p>
              <p>The plan is to steer the agents with persona vectors. Until then, read any pattern in the traits as noise.</p>
            </Panel>
            <Panel title="Credits" variant="yellow">
              <p>{ART_CREDIT}</p>
              <p>
                Code: <a href={REPO}>github.com/mx60s/ohol-agents</a>
              </p>
            </Panel>
          </div>
        </div>
      </div>
    </SiteLayout>
  );
}

mount(west89 ? <AboutWest /> : <About />);
