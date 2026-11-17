// Q1: do traits affect survival and reaching adulthood?
import { ADULT_AGE, LIFESPAN_YEARS, type Q1Adult, type Q1Survival } from "./analysis.ts";
import { Axes, barPath, extent, fmt, fmtP, fmtSigned, linear, NotEnough, pointColorer, Svg } from "./charts.tsx";
import { Figure } from "./Figure.tsx";
import { olsBand } from "./stats.ts";

export function AgeAtDeath({ res, dim }: { res: Q1Survival; dim: string }) {
  const W = 640;
  const H = 330;
  const m = { l: 50, r: 16, t: 14, b: 44 };
  const pts = res.points;
  const color = pointColorer(pts.map((p) => p.lineageId));
  const f = res.fit;
  const t = res.test;
  return (
    <Figure
      variant="navy"
      className="span-7"
      head="Age at death vs trait"
      title={`${dim} vs age`}
      n={`n = ${pts.length} · ${res.deaths} died · ${res.censored} censored`}
      foot={
        <>
          <span>fit (deaths only): {f ? `${fmtSigned(f.b, 1)} y per unit, 95% CI [${fmt(f.ciB[0], 1)}, ${fmt(f.ciB[1], 1)}]` : "needs ≥ 5 deaths with spread"}</span>
          <span>ρ = {fmtSigned(t?.stat)} · {fmtP(t?.p)}{t ? ` · ${t.clusters} families` : ""}</span>
        </>
      }
    >
      {!pts.length ? (
        <NotEnough w={W} h={H} why="no lives with this trait yet" />
      ) : (
        (() => {
          const x = linear(...extent(pts.map((p) => p.x)), m.l, W - m.r);
          const yMax = Math.max(LIFESPAN_YEARS, Math.ceil(Math.max(0, ...pts.map((p) => p.age)) / 5) * 5);
          const y = linear(0, yMax, H - m.b, m.t);
          const deadX = pts.filter((p) => p.event).map((p) => p.x);
          let band = "";
          let line: [number, number, number, number] | null = null;
          if (f && deadX.length) {
            const lo = Math.min(...deadX);
            const hi = Math.max(...deadX);
            const steps = 40;
            const xs = Array.from({ length: steps + 1 }, (_, i) => lo + ((hi - lo) * i) / steps);
            const clampY = (v: number) => y(Math.max(0, Math.min(yMax, v)));
            const up = xs.map((v) => `${x(v)},${clampY(olsBand(f, v)[1])}`);
            const dn = xs.map((v) => `${x(v)},${clampY(olsBand(f, v)[0])}`).reverse();
            band = [...up, ...dn].join(" ");
            line = [x(lo), clampY(f.a + f.b * lo), x(hi), clampY(f.a + f.b * hi)];
          }
          return (
            <Svg w={W} h={H} label={`${dim} vs age at death`}>
              <Axes x={x} y={y} m={m} w={W} h={H} yTicks={[0, 14, 30, 45, 60, ...(yMax > 60 ? [yMax] : [])]} xTitle={`${dim} (trait units)`} yTitle="Age (game years)" xFmt={(v) => fmt(v, 1)} />
              <line x1={m.l} x2={W - m.r} y1={y(ADULT_AGE)} y2={y(ADULT_AGE)} className="ref-line" />
              <text x={W - m.r - 4} y={y(ADULT_AGE) - 5} textAnchor="end" className="ref-label">
                adult ({ADULT_AGE})
              </text>
              {band && <polygon points={band} className="ci-band" />}
              {line && <line x1={line[0]} y1={line[1]} x2={line[2]} y2={line[3]} className="fit-line" />}
              {pts.map((p) => {
                const cx = x(p.x);
                const cy = y(p.age);
                const c = color(p.lineageId);
                return (
                  <g key={p.lifeId}>
                    <title>{`${p.name ?? p.lifeId} · ${dim} ${fmtSigned(p.x)} · ${p.event ? `died at ${fmt(p.age, 1)}` : `${p.status}, age ${fmt(p.age, 1)} so far`}`}</title>
                    {p.event ? (
                      <circle cx={cx} cy={cy} r={4.5} fill={c} className="pt" />
                    ) : (
                      <>
                        <circle cx={cx} cy={cy} r={4} fill="var(--parchment-hi)" stroke={c} strokeWidth={2} />
                        <path d={`M${cx - 3.5} ${cy - 7} L${cx} ${cy - 11} L${cx + 3.5} ${cy - 7}`} fill="none" stroke={c} strokeWidth={1.6} />
                      </>
                    )}
                  </g>
                );
              })}
            </Svg>
          );
        })()
      )}
      <div className="key">● died · ○↑ alive or lost: age so far, a lower bound, left out of the fit</div>
    </Figure>
  );
}

export function Adulthood({ res, dim }: { res: Q1Adult; dim: string }) {
  const W = 460;
  const H = 330;
  const m = { l: 50, r: 12, t: 16, b: 58 };
  const t = res.trend;
  return (
    <Figure
      variant="navy"
      className="span-5"
      head="Reached adulthood, by trait third"
      title={`Share reaching ${ADULT_AGE}`}
      n={`n = ${res.n} · excl. ${res.bornAdult} born adult, ${res.unknown} still children`}
      foot={
        <>
          <span>95% Wilson intervals</span>
          <span>trend ρ = {fmtSigned(t?.stat)} · {fmtP(t?.p)}</span>
        </>
      }
    >
      {res.n < 3 ? (
        <NotEnough w={W} h={H} why={`${res.n} li${res.n === 1 ? "fe" : "ves"} old enough to have had the chance`} />
      ) : (
        (() => {
          const y = linear(0, 1, H - m.b, m.t);
          const bw = (W - m.l - m.r) / 3;
          const x = linear(0, 3, m.l, W - m.r);
          return (
            <Svg w={W} h={H} label={`share reaching ${ADULT_AGE} by ${dim} third`}>
              <Axes x={x} y={y} m={m} w={W} h={H} xTicks={[]} yTicks={[0, 0.25, 0.5, 0.75, 1]} yFmt={(v) => `${Math.round(v * 100)}%`} yTitle={`Reached ${ADULT_AGE}`} xTitle={dim} />
              {res.bars.map((b, i) => {
                const cx = m.l + bw * (i + 0.5);
                const w = Math.min(64, bw * 0.5);
                if (!b.n || b.p == null)
                  return (
                    <text key={b.label} x={cx} y={y(0.1)} textAnchor="middle" className="muted-label">
                      n = 0
                    </text>
                  );
                const top = y(b.p);
                return (
                  <g key={b.label}>
                    <title>{`${b.label} third: ${b.k}/${b.n} reached ${ADULT_AGE} (${Math.round(b.p * 100)}%, 95% CI ${Math.round((b.lo ?? 0) * 100)}–${Math.round((b.hi ?? 0) * 100)}%)`}</title>
                    <path d={barPath(cx - w / 2, w, top, y(0))} className="bar" />
                    <line x1={cx} x2={cx} y1={y(b.lo!)} y2={y(b.hi!)} className="whisker" />
                    <line x1={cx - 8} x2={cx + 8} y1={y(b.lo!)} y2={y(b.lo!)} className="whisker" />
                    <line x1={cx - 8} x2={cx + 8} y1={y(b.hi!)} y2={y(b.hi!)} className="whisker" />
                    <text x={cx + w / 2 + 5} y={Math.min(top, y(0) - 6) - 2} className="val-label">
                      {b.k}/{b.n}
                    </text>
                    <text x={cx} y={H - m.b + 16} textAnchor="middle" className="cat-label">
                      {b.label}
                    </text>
                    <text x={cx} y={H - m.b + 30} textAnchor="middle" className="mono-label">
                      {fmt(b.min, 1)} to {fmt(b.max, 1)}
                    </text>
                  </g>
                );
              })}
            </Svg>
          );
        })()
      )}
    </Figure>
  );
}
