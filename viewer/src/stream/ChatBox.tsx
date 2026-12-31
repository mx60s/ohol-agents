// The camera's chat box: what the people on screen said lately, as a transcript (newest at the
// bottom). Names wear the speaker's hair colour and flower, the same colour as their label and their
// "…" pip over the head in a crowd. Every piece of model text renders as escaped React text.

import type { Flower } from "../api-types.ts";
import { gestureLabel } from "./conversation.ts";
import { useState, useRef, useLayoutEffect, type CSSProperties } from "react";
import { FlowerIcon } from "../shared/index.ts";
import { shortName, panelLines, type ChatLine } from "./crowd.ts";

export function ChatBox({ lines, colorOf, flowerOf, focusPlayerId, docked, panel }: { lines: ChatLine[]; colorOf: (playerId: number) => string | null; flowerOf: (playerId: number) => Flower | null; focusPlayerId: number | null; docked?: boolean; panel?: boolean }) {
  const [expanded,setExpanded] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    if ((expanded || panel) && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [expanded, panel, panel ? lines[lines.length - 1]?.key : null]);
  if (!lines.length && !panel) return null;
  const n = lines.length;
  const visible = panel ? panelLines(lines) : expanded ? lines : lines.slice(-2);
  return (
    <div className={`cam-chat${expanded ? " is-expanded" : ""}${docked ? " is-docked" : ""}${panel ? " is-panel" : ""}`} aria-label="what people nearby said">
      {panel && !n && <p className="quiet">No recent conversation nearby.</p>}
      {!panel && n > 2 && <button className="earlier" type="button" aria-expanded={expanded} onClick={() => setExpanded(v=>!v)}>
        {expanded ? "Latest" : `+${n-2} earlier`}
      </button>}
      <ol ref={list} aria-live="polite" aria-relevant="additions">
        {visible.map((l, i) => {
          const color = colorOf(l.playerId);
          const flower = flowerOf(l.playerId);
          // older lines fade back a little; the newest three stay full strength
          const age = visible.length - 1 - i;
          const opacity = age < 3 ? 1 : 0.86;
          return (
            <li key={l.key} className={`${l.emote ? "is-emote" : ""}${l.cross ? " is-cross" : ""}${l.playerId === focusPlayerId ? " is-focus" : ""}`} style={{ opacity, ...(color ? ({ "--who": color } as CSSProperties) : {}) }}>
              <span className="spk">
                {flower ? <FlowerIcon flower={flower} size={20} className="fl" /> : <span className="sw" aria-hidden="true" />}
                <b className="ugc">{shortName(l.name)}</b>
                {l.cross && l.family && <span className="fam ugc">{l.family}</span>}
              </span>{" "}
              {l.emote ? <span className="tx em">({gestureLabel(l.emote)})</span> : <span className="tx ugc">{l.text}</span>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
