import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { LifeRecord } from "../api-types.ts";
import { displayName } from "../shared/format.ts";
import { Panel } from "../theme/index.ts";
import { Note, Seg } from "./ui.tsx";
import {
  allocation, groups, matchesLife, reader, visibleEntries,
  type Archive, type Entry, type Group, type View,
} from "./lifeArchive.ts";
import "./lifeHistory.css";

const LIBRARY = "https://mmcr-paper--ohol-west89-library-records.us-east.modal.run/lives/";
const PAGE = 30;
const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (n: number) => n < 0.05 ? "<0.1%" : n.toFixed(1) + "%";

function useArchive(life: LifeRecord) {
  const [archive, setArchive] = useState<Archive>();
  const [pending, setPending] = useState<number>();
  const [error, setError] = useState(false);
  const { lifeId, playerId, agentId, lifeIndex, bornAt } = life;
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    const abort = new AbortController();
    async function read() {
      try {
        const response = await fetch(LIBRARY + playerId, {signal:abort.signal, credentials:"omit"});
        if (!response.ok) throw new Error("Archive unavailable");
        const data = await response.json() as Archive | { pending: true; through: number };
        if (stopped) return;
        if ("pending" in data) setPending(data.through);
        else {
          if (!matchesLife(data, {lifeId, agentId, lifeIndex, bornAt})) throw new Error("Mismatched archive");
          setArchive(old => old && old.through >= data.through && old.closed === data.closed ? old : data);
          setError(false);
          if (data.closed) return;
        }
        setError(false);
      } catch {
        if (stopped) return;
        setError(true);
      }
      timer = window.setTimeout(read, 60000);
    }
    void read();
    return () => { stopped = true; abort.abort(); window.clearTimeout(timer); };
  }, [lifeId, playerId, agentId, lifeIndex, bornAt]);
  return { archive, pending, error };
}

function Breakdown({ rows, selected, choose }: {rows: Entry[]; selected?: Group; choose: (key: Group) => void}) {
  const [unit, setUnit] = useState<"rounds" | "choices">("rounds");
  const { total, parts } = useMemo(() => allocation(rows, unit), [rows, unit]);
  return (
    <Panel title="How they spent their time" variant="green" className="life-time" id="activity">
      <div className="life-toolbar">
        <Seg label="Count by" options={[{key:"rounds", label:"Game rounds"}, {key:"choices", label:"Actions"}]} value={unit} onChange={setUnit} />
        <span>{fmt(total)} {unit === "rounds" ? "rounds covered" : "actions recorded"}</span>
      </div>
      <div className="life-bar" aria-hidden>
        {parts.map(p => <span key={p.key} style={{width:p.share+"%",background:groups[p.key][1]}} />)}
      </div>
      <div className="life-parts">
        {parts.map(p => (
          <button key={p.key} type="button" aria-pressed={selected === p.key} onClick={() => choose(p.key)}
            title={"Filter the log to " + fmt(p.n) + (unit === "choices" ? " actions" : " rounds")}>
            <span className="life-swatch" style={{background:groups[p.key][1]}} />
            <span>{groups[p.key][0]}</span>
            <strong>{pct(p.share)}</strong>
          </button>
        ))}
      </div>
      <details>
        <summary>How the percentages work</summary>
        <p>Each action counts once, including failed attempts. Game rounds estimate the time until the next decision, so a long walk or wait can count more. The last action counts as one round, as do gaps over ten rounds. A reflection belongs to the action that started it.</p>
        <p>These groups describe commands. Picking something up includes confirmed pickups. Other uses of a tool or tile count under Using objects. People &amp; gifts includes carrying a baby, giving things and acting on another person. Memory &amp; planning includes recipe searches. Select any group to see the underlying turns.</p>
      </details>
    </Panel>
  );
}

function Item({ row, agent, notebook }: {row: Entry; agent: string; notebook: boolean}) {
  const speech = row.tool === "say";
  return (
    <li className={row.note ? "life-note" : ""}>
      <div className="life-when">
        {row.age != null && <b>Age {Math.floor(row.age)}</b>}
        <span>Round {fmt(row.round)}</span>
        {row.failed && <span className="life-failed">Failed</span>}
        <a href={reader + "#" + agent + "/" + row.t} target="_blank" rel="noreferrer">View turn ↗</a>
      </div>
      {!notebook && <p className="life-command ugc">{speech ? "Speech · “" + row.action + "”" : row.action}</p>}
      {row.note && <p className="life-written ugc">{row.note}</p>}
      {!notebook && row.reflection && <p className="ugc">{row.reflection}</p>}
      {!notebook && row.goal && <p className="ugc"><b>Goal </b>{row.goal}</p>}
      {!notebook && row.intent && <p className="life-intent ugc">{row.intent}</p>}
      {!notebook && row.result && <p className="life-result ugc">{row.result}</p>}
    </li>
  );
}

function Entries({doc, view, change, group}: {
  doc: Archive; view: View; change: (v: View) => void; group?: Group;
}) {
  const [query, setQuery] = useState("");
  const [reverse, setReverse] = useState(true);
  const [index, setIndex] = useState(0);
  const matches = useMemo(() => {
    const list = visibleEntries(doc.rows, view, query, group);
    return reverse ? list.reverse() : list;
  }, [doc.rows, view, query, group, reverse]);
  const pages = Math.ceil(matches.length / PAGE);
  const start = index * PAGE;
  const notes = doc.rows.filter(r => r.note).length;
  const notebook = view === "memories";
  const pager = pages > 1 && (
    <div className="life-pager">
      <button type="button" disabled={!index} onClick={() => jump(index - 1)}>← Back</button>
      <select aria-label="Log page" value={index} onChange={e => jump(Number(e.target.value))}>
        {Array.from({length:pages}, (_, i) => (
          <option key={i} value={i}>Page {i+1} · Round {fmt(matches[i*PAGE].round)}</option>
        ))}
      </select>
      <button type="button" disabled={index+1 >= pages} onClick={() => jump(index + 1)}>Next →</button>
    </div>
  );
  function jump(next: number) {
    setIndex(next);
    document.getElementById("memories")?.scrollIntoView({block:"start"});
  }
  return (
    <>
      <Seg<View> className="life-tabs" label="Log contents" value={view} onChange={change} options={[
        {key:"all",label:"All entries"}, {key:"memories",label:"Saved notes (" + notes + ")"},
        {key:"speech",label:"Speech"}, {key:"reflections",label:"Reflections"},
      ]} />
      {notebook && <p className="life-hint">These are notes the game accepted at the time. A repeated save can appear twice, and older notes may have left memory.</p>}
      {group && <button className="life-filter" onClick={() => change("all")}>{groups[group][0]} · Clear ×</button>}
      <div className="tools life-tools">
        <input className="search" type="search" aria-label="Search this life" value={query}
          placeholder={notebook ? "Search notes" : "Search text or round"} onChange={e => {setIndex(0); setQuery(e.target.value);}} />
        <select aria-label="Order" value={reverse ? "new" : "old"} onChange={e => {setIndex(0); setReverse(e.target.value === "new");}}>
          <option value="new">Newest first</option><option value="old">Oldest first</option>
        </select>
        <span className="count">{matches.length ? fmt(start+1) + "–" + fmt(Math.min(start+PAGE, matches.length)) + " of " : ""}{fmt(matches.length)}</span>
      </div>
      {pager}
      {!matches.length && <Note>{query ? "No matches in this selection." : notebook ? "No confirmed saves in this part of the archive." : "No matching entries."}</Note>}
      <ol className="life-items">
        {matches.slice(start,start+PAGE).map(row => <Item key={row.seq} row={row} agent={doc.agent} notebook={notebook} />)}
      </ol>
      {pager}
    </>
  );
}

export function LifeHistory({life, recent}: {life: LifeRecord; recent: ReactNode}) {
  const { archive, pending, error } = useArchive(life);
  const [view, setView] = useState<View>(() => location.hash === "#memories" ? "memories" : "all");
  const [group, setGroup] = useState<Group>();
  const through = archive?.through ?? pending;
  useEffect(() => {
    function onHash() {
      if (location.hash === "#activity") return;
      setGroup(undefined);
      setView(location.hash === "#memories" ? "memories" : "all");
    }
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    if (location.hash === "#activity" && archive) {
      document.getElementById("activity")?.scrollIntoView({block:"start"});
    } else if ((location.hash === "#memories" || location.hash === "#log") && (archive || pending)) {
      document.getElementById("memories")?.scrollIntoView({block:"start"});
    }
  }, [!!archive, !!pending]);
  function change(v: View, key?: Group) {
    setView(v);
    setGroup(key);
    history.replaceState(null, "", location.pathname + location.search + (v === "memories" ? "#memories" : "#log"));
  }
  return (
    <>
      {archive?.rows.length ? <Breakdown rows={archive.rows} selected={group} choose={key => {
        change("all", key === group ? undefined : key);
        document.getElementById("memories")?.scrollIntoView({block:"start"});
      }} /> : null}
      <section id="log" className="life-history">
        <Panel title="Life log" variant="navy" id="memories" sub={archive && fmt(archive.rows.length) + " entries"}>
          {error && <Note tone="error">The archive is slow to respond. Retrying automatically.</Note>}
          {!archive && !pending && !error && <Note>Opening this life’s archive…</Note>}
          {!archive && pending && <Note>This life hasn’t reached the archive yet. The camera’s recent events are below.</Note>}
          {through != null && <div className="life-coverage">
            <span><strong className="ugc">{displayName(life.name)}</strong> · {archive?.closed ? "Archived life" : "Archive through round " + fmt(through)}</span>
            {archive && <a href={reader + "#" + archive.agent} target="_blank" rel="noreferrer">Detailed reader ↗</a>}
          </div>}
          {archive && !archive.closed && <details className="life-new"><summary>Latest camera events</summary>{recent}</details>}
          {archive && <Entries key={view + (group ?? "")} doc={archive} view={view} change={change} group={group} />}
        </Panel>
        {!archive && (pending || error) ? recent : null}
      </section>
    </>
  );
}
