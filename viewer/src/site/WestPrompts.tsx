import { useState } from "react";
import { pageHref } from "../data/config.ts";
import { Panel } from "../theme/index.ts";
import { ColonyLayout } from "./ColonyLayout.tsx";
import { reader } from "./lifeArchive.ts";
import row from "./west89-prompts.json";
import "./westGuide.css";

function Copy({ text, label }: {text: string; label: string}) {
  const [state, setState] = useState("Copy");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("Copied");
    } catch {
      setState("Select text to copy");
    }
    window.setTimeout(() => setState("Copy"), 2400);
  }
  return <button type="button" className="btn is-ghost sm" aria-label={"Copy " + label} onClick={copy}>{state}</button>;
}

export function WestPrompts() {
  // Display the supplied strings unchanged. Only the tool schemas are folded on first load.
  const boundary = row.system.indexOf('\n{"name":"look"');
  const head = boundary < 0 ? row.system : row.system.slice(0, boundary);
  const tools = boundary < 0 ? "" : row.system.slice(boundary + 1);
  const link = reader + "#a24.9/" + row.t;
  return (
    <ColonyLayout active="agents">
      <div className="as west-guide">
        <div className="page-title">
          <h1>What the model sees</h1>
          <a href={pageHref("agent", {life:"pilot-v38-89-west:324"})}>Hana VIII Lagro’s life log →</a>
        </div>
        <p className="guide-lede">
          The <strong>system prompt</strong> gives the player instructions. The <strong>user prompt</strong> is the latest update from the game.
          These are the exact messages from one ordinary turn.
        </p>
        <div className="grid guide-example">
          <div className="span-6 stack">
            <Panel title="Example user prompt" variant="green">
              <div className="guide-prompt-meta">
                <b>Hana VIII Lagro · Age {row.age}</b>
                <Copy label="user prompt" text={row.user} />
              </div>
              <pre className="guide-message">{row.user}</pre>
              <p className="guide-context">Earlier conversation is omitted. <a href={link} target="_blank" rel="noreferrer">Round {row.round.toLocaleString("en-US")} ↗</a></p>
            </Panel>
          </div>
          <div className="span-6 stack">
            <Panel title="System prompt" variant="navy">
              <div className="guide-prompt-meta">
                <b>DeepSeek V4.1 Flash 1214</b>
                <Copy label="full system prompt" text={row.system} />
              </div>
              <pre className="guide-message">{head}</pre>
              {tools && <details className="guide-tools">
                <summary>Tool definitions ({tools.split("\n").length})</summary>
                <pre className="guide-message">{tools}</pre>
              </details>}
              <p className="guide-context">Copy includes the tool definitions.</p>
            </Panel>
          </div>
        </div>
      </div>
    </ColonyLayout>
  );
}
