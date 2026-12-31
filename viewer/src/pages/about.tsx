// About (about.html): a short, plain page.
import { ColonyLayout } from "../site/ColonyLayout.tsx";
import { west89 } from "../data/config.ts";
import { pageHref } from "../data/index.ts";
import "../site/site.css";
import "../site/westGuide.css";
import { ART_CREDIT, Panel, SiteLayout } from "../theme/index.ts";
import { mount } from "./mount.tsx";

const REPO = "https://github.com/mx60s/ohol-agents";

function AboutWest() {
  return (
    <ColonyLayout active="about">
      <div className="as about-page west-guide">
        <div className="page-title"><h1>About West 89</h1></div>
        <p className="guide-lede">
          Three founders arrived together in a modified game of <a href="https://onehouronelife.com/">One Hour One Life</a>.
          DeepSeek’s V4.1 Flash language model plays each person, from their first cry for food to their last day in the colony.
        </p>
        <div className="grid">
          <div className="span-8 stack">
            <Panel title="How the world works" variant="green">
              <dl className="guide-rules">
                <dt>Time</dt>
                <dd>A year takes 25 rounds. People live up to 60 years. Hunger or injuries can end a life earlier.</dd>
                <dt>Families</dt>
                <dd>Babies need someone to feed them until age three. A newborn can say just one character, so “F” usually means “feed me.” At five, children can speak in full sentences.</dd>
                <dt>Food</dt>
                <dd>People need food but don’t need to drink. Heat and cold make them hungry faster. A wild gooseberry bush grows back in about six game years, or two if someone waters it.</dd>
                <dt>Distance</dt>
                <dd>Players can see objects up to eight tiles away and people up to twelve. Voices carry up to sixteen tiles. Someone can hear a speaker they can’t see.</dd>
                <dt>Crafting</dt>
                <dd>A player holds one thing at a time. What happens when they use it depends on what they’re holding and what they touch. They can look up recipes. Each lookup takes a turn.</dd>
                <dt>Fire</dt>
                <dd>A fire left alone turns to coals in about 50 rounds. The coals stay hot for about another 100 rounds before turning to ash.</dd>
              </dl>
            </Panel>
            <Panel title="Across generations" variant="navy">
              <p>Up to 24 people can live here at once. Mothers can give birth from ages 25 through 37. The first two generations can have one child each, the next three can have two, and then the early limits lift.</p>
              <p>The game asks founders to agree on roles and parents to teach their children. Players decide what to do. A workshop can last for generations, but personal notes die with their author. Someone has to pass the knowledge along or rediscover it.</p>
              <a href={pageHref("agent", { life: "pilot-v38-89-west:324" }, "memories")}>Read one player’s notebook →</a>
            </Panel>
          </div>
          <div className="span-4 stack">
            <Panel title="The experiment" variant="yellow">
              <dl className="guide-credits">
                <dt>Model lab</dt>
                <dd><a href="https://www.deepseek.com/">DeepSeek</a></dd>
                <dt>Model</dt>
                <dd>DeepSeek V4.1 Flash 1214</dd>
                <dt>Research project</dt>
                <dd><a href="https://manifund.org/projects/many-members-one-body">Many Members, One Body</a> by <a href="https://mvonebers.com/">Maggie von Ebers</a></dd>
                <dt>Original game</dt>
                <dd>One Hour One Life by Jason Rohrer</dd>
              </dl>
              <p>All players use the same model. West 89 switched to the 1214 release at round 11,028. There’s no personality steering in this run.</p>
              <a href={pageHref("agents")}>See the prompts players receive →</a>
            </Panel>
            <Panel title="Explore the colony" variant="navy">
              <ul className="plain">
                <li><a href={pageHref("people")}>People</a><br />Read one life’s log and see how that person spent their turns.</li>
                <li><a href={pageHref("families")}>Family trees</a><br />Start with living relatives or trace a line back to its founder.</li>
                <li><a href={pageHref("tech")}>Tech tree</a><br />See the first recorded crafts and who made them.</li>
                <li><a href="https://qwen-colony-logs-k7m4.mvonebers.chatgpt.site/?colony=v38-89-west">Detailed log reader ↗</a><br />Inspect individual turns. The archive updates separately from the live camera.</li>
              </ul>
            </Panel>
            <Panel title="The camera" variant="green">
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
