// 1920x1080 stream overlay (stream.html; <body class="stream">). PLACEHOLDER: the stream-page builder replaces this.
import { useLives, useWorldState } from "../data/index.ts";
import { displayName, formatAge, PersonFigure } from "../shared/index.ts";
import { Panel, Sticker, Wordmark } from "../theme/index.ts";
import { mount } from "./mount.tsx";

function Stream() {
  const w = useWorldState();
  const { byId, traitDims } = useLives();
  const focus = w.state?.focus;
  const agent = w.state?.agents.find((a) => a.agentId === focus?.agentId) ?? null;
  const life = agent?.lifeId ? byId[agent.lifeId] : undefined;
  return (
    <div style={{ width: 1920, height: 1080, position: "relative", overflow: "hidden" }}>
      <div style={{ position: "absolute", left: 32, top: 24 }}>
        <Wordmark size="lg" />
      </div>
      <Sticker variant="live" size={110} style={{ position: "absolute", right: 48, top: 32, fontSize: 24 }}>
        LIVE!
      </Sticker>
      <div style={{ position: "absolute", left: 32, top: 140, width: 560 }}>
        <Panel title="Now following">
          {agent ? (
            <div style={{ display: "flex", gap: 16, alignItems: "flex-end", fontSize: "var(--stream-body)" }}>
              <div className="portrait-frame portrait-well">
                <PersonFigure displayId={life?.displayId} age={agent.age} female={agent.female} lineageId={agent.lineageId} traits={agent.traits} traitDims={traitDims} size={260} />
              </div>
              <div className="ugc">
                <b>{displayName(agent.name)}</b>, {formatAge(agent.age)}
                <br />
                <span className="hand">{agent.lastSaid}</span>
              </div>
            </div>
          ) : (
            <p style={{ fontSize: "var(--stream-body)" }}>Nobody is alive right now.</p>
          )}
        </Panel>
      </div>
      <div style={{ position: "absolute", left: 32, bottom: 32, width: 900 }}>
        <Panel title="The story so far" variant="dark">
          <p className="news ugc" style={{ fontSize: "var(--stream-body)", margin: 0 }}>
            {w.state?.story?.text ?? "The story has not started yet."}
          </p>
        </Panel>
      </div>
    </div>
  );
}

mount(<Stream />);
