import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import type { Invention } from "../api-types.ts";
import { pageHref, queryParam, useInventions } from "../data/index.ts";
import { displayName, ObjectIcon } from "../shared/index.ts";
import { ColonyLayout } from "../site/ColonyLayout.tsx";
import { matchesQuery, pageSlice } from "../site/logic.ts";
import { catalog, categories, illustrations, type Path } from "../site/techCatalog.ts";
import { inventionIndex } from "../site/tech.ts";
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

function Row({path, firsts, site}: {path: Path; firsts: Map<number, Invention>; site: SiteData}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [selection, select] = useState<number>();
  // Hundreds of objects can use thousands of sprites. Draw just the rows near the viewport.
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {rootMargin:"600px 0px"});
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const selected = path.steps.find(([id]) => id === selection);
  const record = selected && firsts.get(selected[0]);
  const width = path.steps.length;
  return (
    <div className="craft-row" ref={ref}>
      <h3>{path.name}</h3>
      <ul className="craft-items" style={{"--cols":width, "--small":width === 4 ? 2 : 3} as CSSProperties}>
        {path.steps.map(([id,label]) => {
          const made = firsts.get(id);
          const makerInfo = made && maker(made, site);
          const art = <span className="craft-icon" aria-hidden>{visible && <ObjectIcon objectId={illustrations.get(id) ?? id} size={48} />}</span>;
          return (
            <li key={id}>
              {made ? (
                <button type="button" className="craft-item known" aria-pressed={selection === id}
                  title={"First recorded maker · " + makerInfo?.name}
                  onClick={() => select(selection === id ? undefined : id)}>
                  {art}<span>{label}</span>
                  <small>✓ {makerInfo?.gen != null ? "Gen " + makerInfo.gen : "Made"}</small>
                </button>
              ) : (
                <div className="craft-item future" title="No first craft recorded">
                  {art}<span>{label}</span>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {record && <div className="craft-first">
        <b>{record.item}</b> <Credit record={record} site={site} />
      </div>}
    </div>
  );
}

function Tree({ records, site }: Props) {
  const firsts = useMemo(() => inventionIndex(records), [records]);
  const [group, setGroup] = useState(() => catalog.find(s => s.slug === queryParam("category"))?.group ?? "");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"all" | "done" | "future">("all");
  const top = useRef<HTMLDivElement>(null);
  function choose(g: string) {
    setGroup(g);
    history.replaceState(null, "", pageHref("tech", {category: catalog.find(s => s.group === g)?.slug}));
    if (top.current && top.current.getBoundingClientRect().top < 0) top.current.scrollIntoView();
  }
  const sections = catalog.filter(s => !group || group === s.group).map(s => {
    const paths = s.paths.map(p => ({
      ...p,
      steps: p.steps.filter(([id, label]) => {
        const found = firsts.get(id);
        if (status === "done" && !found || status === "future" && found) return false;
        return !query || matchesQuery(query, s.title, p.name, p.keywords, label, found?.item ?? "", found ? maker(found,site).name : "");
      }),
    })).filter(p => p.steps.length);
    return {...s,paths};
  }).filter(s => s.paths.length);
  return (
    <div className="craft-browser" ref={top}>
      <div className="tools craft-tools">
        <input className="search" type="search" aria-label="Search tech tree" placeholder="Search crafts or makers"
          value={query} onChange={e => setQuery(e.target.value)} />
        <select className="craft-mobile" value={group} aria-label="Technology category" onChange={e => choose(e.target.value)}>
          <option value="">All categories</option>
          {categories.map(s => <option key={s.group} value={s.group}>{s.title}</option>)}
        </select>
        <Seg label="Progress" options={[{key:"all",label:"All"}, {key:"done",label:"✓ Made"}, {key:"future",label:"Unrecorded",title:"No first craft for this item appears in the available West 89 log."}]} value={status} onChange={setStatus} />
      </div>
      <div className="craft-columns">
        <nav className="panel craft-sections" aria-label="Technology categories">
          <button type="button" aria-pressed={!group} onClick={() => choose("")}>All categories</button>
          {categories.map(s => {
            const ids = new Set(s.paths.flatMap(p => p.steps.map(([id]) => id)));
            const made = [...ids].filter(id => firsts.has(id)).length;
            return (
              <button type="button" key={s.group} data-category={s.slug} aria-pressed={group === s.group} onClick={() => choose(s.group)}>
                {s.title}<small>{made}/{ids.size}</small>
              </button>
            );
          })}
        </nav>
        <div className="stack craft-shelf">
          {sections.map((s,i) => (
            <Panel key={s.group} title={s.title} variant={i % 2 === 0 ? "green" : "navy"} bare>
              {s.paths.map(p => <Row key={p.name} path={p} firsts={firsts} site={site} />)}
            </Panel>
          ))}
          {!sections.length && <Note>No matching crafts. <button type="button" className="btn is-ghost sm"
            onClick={() => {setQuery(""); choose(""); setStatus("all");}}>Clear filters</button></Note>}
        </div>
      </div>
    </div>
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
    <Panel id="discoveries" title="First craft log">
      <div className="tools">
        <input className="search" type="search" aria-label="Search items or makers" placeholder="Search items or makers"
          value={query} onChange={e => { setQuery(e.target.value); setPage(0); }} />
        <Seg label="Sort by time" options={[{ key: "recent", label: "Newest" }, { key: "earliest", label: "Oldest" }]}
          value={order} onChange={o => { setOrder(o); setPage(0); }} />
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
        </div>
        {error && <Note tone="error">{inventions.length ? "Showing the last available records." : "The invention log is unavailable. Retrying…"}</Note>}
        {inventions.length === 0
          ? !error && <Note>{loading ? "Loading inventions…" : "No inventions recorded yet."}</Note>
          : <div className="stack">
              {inventions.length === LIMIT && <Note>Only the latest {LIMIT} inventions are available. Earlier milestones may be missing.</Note>}
              <Tree records={inventions} site={site} />
              <Archive records={inventions} site={site} />
            </div>}
      </div>
    </ColonyLayout>
  );
}

mount(<TechPage />);
