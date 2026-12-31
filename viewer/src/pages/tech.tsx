import { useMemo, useState } from "react";
import type { Invention } from "../api-types.ts";
import { pageHref, useInventions } from "../data/index.ts";
import { displayName, ObjectIcon } from "../shared/index.ts";
import { ColonyLayout } from "../site/ColonyLayout.tsx";
import { matchesQuery, pageSlice } from "../site/logic.ts";
import { branches, inventionIndex } from "../site/tech.ts";
import { Note, Pager, Seg } from "../site/ui.tsx";
import { useSite, type SiteData } from "../site/useSite.ts";
import { Panel } from "../theme/index.ts";
import { mount } from "./mount.tsx";
import "../site/site.css";
import "../site/tech.css";

const LIMIT = 200; // maximum published by the spectator feed
const PAGE_SIZE = 12;
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function maker(record: Invention, site: SiteData) {
  const life = record.lifeId ? site.byId[record.lifeId] : undefined;
  return { name: displayName(life?.name || record.name, "Unknown maker"), gen: life?.generation };
}

function Credit({ record, site }: { record: Invention; site: SiteData }) {
  const { name, gen } = maker(record, site);
  return (
    <span className="tech-credit">
      {record.lifeId ? <a href={pageHref("agent", { life: record.lifeId })}>{name}</a> : name}
      {gen != null && <span>Gen {gen}</span>}
      <time dateTime={new Date(record.t).toISOString()} title={new Date(record.t).toLocaleString()}>{date.format(record.t)}</time>
    </span>
  );
}

type Props = { records: Invention[]; site: SiteData };

function Tree({ records, site }: Props) {
  const firsts = useMemo(() => inventionIndex(records), [records]);
  const [branch, setBranch] = useState(branches[0]);
  const [selected, setSelected] = useState<number>();
  const current = branch.steps.find(s => s.id === selected)
    ?? [...branch.steps].reverse().find(s => firsts.has(s.id)) ?? branch.steps[0];
  const credit = firsts.get(current.id);
  const related = current.relatedFirst && firsts.get(current.relatedFirst);
  function choose(name: string) {
    setBranch(branches.find(b => b.name === name) ?? branches[0]);
    setSelected(undefined);
  }

  return (
    <Panel title="Crafting paths" variant="green" bare>
      <div className="tech-tree">
        <div className="tech-paths" role="group" aria-label="Crafting paths">
          {branches.map(b => (
            <button key={b.name} type="button" aria-pressed={b === branch} onClick={() => choose(b.name)}>
              {b.name}
              <span className="tech-dots" aria-hidden="true">
                {b.steps.map(s => <i key={s.id} className={firsts.has(s.id) ? "made" : ""} />)}
              </span>
            </button>
          ))}
        </div>
        <div className="tech-explore">
          <div className="tools tech-mobile">
            <select aria-label="Crafting path" value={branch.name} onChange={e => choose(e.target.value)}>
              {branches.map(b => <option key={b.name}>{b.name}</option>)}
            </select>
          </div>
          <h2>{branch.name}</h2>
          <p className="tech-lede news">{branch.note}</p>
          <div className={branch.parallel ? "tech-steps" : "tech-steps linked"} role="group" aria-label="Select a milestone">
            {branch.steps.map(s => {
              const record = firsts.get(s.id);
              const gen = record && maker(record, site).gen;
              return (
                <button type="button" key={s.id} aria-pressed={current === s}
                  className={record ? "made" : ""} onClick={() => setSelected(s.id)}>
                  <span className="tech-art" aria-hidden="true"><ObjectIcon objectId={s.cropIcon ?? s.id} size={58} /></span>
                  <span>{s.label}</span>
                  <small>{record ? (gen == null ? "✓ Made" : "✓ Gen " + gen) : "No record"}</small>
                </button>
              );
            })}
          </div>
          <div className="tech-detail" aria-live="polite">
            <strong>{credit?.item ?? current.label}</strong>
            {credit ? <Credit record={credit} site={site} /> : <span className="muted sm">No first craft in this log</span>}
            <p>{current.recipe}</p>
            {related && <div className="tech-also">
              <span className="muted">Related first</span>
              <b>{related.item}</b>
              <Credit record={related} site={site} />
            </div>}
          </div>
          <div className="tech-related">
            <span className="caps">Related paths</span>
            {branch.related.map(name => <button key={name} type="button" onClick={() => choose(name)}>{name}</button>)}
          </div>
        </div>
      </div>
      <div className="tech-key">
        Select a milestone to see its recipe. Lines connect related crafts and can skip intermediate steps.
        A check marks an item someone made. The generation belongs to its first recorded maker.
      </div>
    </Panel>
  );
}

function Archive({ records, site }: Props) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [order, setOrder] = useState<"recent" | "earliest">("recent");
  const results = records.filter(r => matchesQuery(query, r.item, maker(r, site).name));
  if (order === "earliest") results.reverse();
  const pg = pageSlice(results, page, PAGE_SIZE);
  return (
    <Panel id="discoveries" title="First craft log" sub={records.length + " items"}>
      <div className="tools">
        <input className="search" type="search" aria-label="Search items or makers" placeholder="Search items or makers"
          value={query} onChange={e => { setQuery(e.target.value); setPage(0); }} />
        <Seg label="Sort by time" options={[{ key: "recent", label: "Newest" }, { key: "earliest", label: "Oldest" }]}
          value={order} onChange={o => { setOrder(o); setPage(0); }} />
        <span className="mono count">{results.length} found</span>
      </div>
      {pg.rows.length === 0 && <Note>No matching inventions.</Note>}
      <ol className="tech-records">
        {pg.rows.map(r => (
          <li key={r.objectId ?? r.item}>
            <span aria-hidden="true">{r.objectId != null && <ObjectIcon objectId={r.objectId} size={40} />}</span>
            <strong>{r.item}</strong>
            <Credit record={r} site={site} />
          </li>
        ))}
      </ol>
      <Pager page={pg.page} pages={pg.pages} total={results.length} size={PAGE_SIZE} onPage={p => {
        setPage(p);
        document.getElementById("discoveries")?.scrollIntoView();
      }} />
    </Panel>
  );
}

function TechPage() {
  const site = useSite();
  const { inventions, loading, error } = useInventions(LIMIT);
  return (
    <ColonyLayout active="tech">
      <div className="as tech">
        <div className="page-title">
          <h1>Tech tree</h1>
          {inventions.length > 0 && <a href="#discoveries">Browse {inventions.length} first crafts ↓</a>}
        </div>
        {error && <Note tone="error">{inventions.length ? "Showing the last available records." : "The invention log is unavailable. Retrying…"}</Note>}
        {inventions.length === 0
          ? !error && <Note>{loading ? "Loading inventions…" : "No inventions recorded yet."}</Note>
          : <div className="stack">
              {inventions.length === LIMIT && <Note>Only the latest {LIMIT} inventions are available. Earlier milestones may be missing.</Note>}
              <Tree records={inventions} site={site} />
              <Archive records={inventions} site={site} />
              <p className="sm muted">The log records each eligible game object once, including intermediate stages and stacks.
                It excludes sightings, hand-gathered materials, edible items and natural growth. Dates use your local time.</p>
            </div>}
      </div>
    </ColonyLayout>
  );
}

mount(<TechPage />);
