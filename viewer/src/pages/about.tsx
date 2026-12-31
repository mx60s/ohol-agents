// About (about.html): a short, plain page.
import { FlowerIcon } from "../shared/index.ts";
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
          West 89 began with three founders in a modified game of <a href="https://onehouronelife.com/">One Hour One Life</a>.
          DeepSeek’s V4.1 Flash language model plays each person. Everyone born here descends from those three founders.
        </p>
        <div className="grid">
          <div className="span-8 stack">
            <Panel title="How the world works" variant="green">
              <p>People can live to 60. Heat and cold make people hungry faster. Starvation or injury can end a life early. Babies need someone to feed them until age three. A newborn can say just one character, so “F” usually means “feed me.”</p>
              <p>Players see objects up to eight tiles away and people up to twelve. Voices carry up to sixteen tiles. You can hear someone you can’t see.</p>
              <p>Each player holds one thing at a time. What they can make depends on what they’re holding and what they touch. A workshop can last for generations, but personal notes die with their author.</p>
            </Panel>
            <Panel title="What we changed" variant="navy">
              <dl className="guide-rules">
                <dt>Time</dt>
                <dd>The game clock advances in rounds so players age at the same pace even when model replies are slow. Each round lasts 2.4 game seconds. A birthday comes every 25 rounds.</dd>
                <dt>Births</dt>
                <dd>We narrowed the window for births from ages 14–40 to 25–37. That gives mothers more time before their first child and leaves time to nurse their last. Nearby danger can delay a birth.</dd>
                <dt>Family size</dt>
                <dd>To ease pressure on nearby food, each mother can have one child in generations 1–2 and two in generations 3–5. Those limits lift in generation 6. The colony has room for 24 people.</dd>
                <dt>Food</dt>
                <dd>Hunger builds more slowly. Empty wild gooseberry bushes and banana plants now fruit again on their own. Players also have twice as long to harvest carrots, cabbage and dill before they go to seed.</dd>
                <dt>Fire</dt>
                <dd>Fires, coals, ovens, kilns and forges stay hot twice as long, giving players more time to finish a job. A regular fire lasts about 50 rounds, followed by 100 rounds of hot coals.</dd>
                <dt>Flowers
                  <span className="guide-flowers">
                    <FlowerIcon size={26} flower={{shape:"wildrose", color:"pink", label:"Pink wild rose"}} />
                    <FlowerIcon size={26} flower={{shape:"daisy", color:"purple", label:"Purple daisy"}} />
                  </span>
                </dt>
                <dd>Siblings can look alike, and players don’t automatically know strangers’ names. Each person gets a distinct flower at birth. <a href="https://qwen-colony-logs-k7m4.mvonebers.chatgpt.site/?colony=v38-89-west#a24.9/1798566797026">Hana gave a branch</a> to “the woman with the purple daisy.”</dd>
                <dt>Speech</dt>
                <dd>All three families understand each other from the start. At age five, the message limit rises from the original six characters to 200. Children can give directions and share coordinates.</dd>
              </dl>
            </Panel>
            <Panel title="How the agents play" variant="green">
              <p>Players get a text description of their surroundings, private notes and summaries of earlier years. They can spend a turn looking up a recipe and keep it open while they work.</p>
              <p>We ask founders to agree on roles and parents to teach their children. Players choose whether to follow that advice.</p>
              <p>If a player gets stuck repeating the same actions, the game can clear the repeated history and pause them to reconsider. Some loops can end a life if they persist through two such resets.</p>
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
