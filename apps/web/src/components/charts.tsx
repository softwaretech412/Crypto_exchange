'use client';
import { useEffect, useRef, useState } from 'react';
import { compactUsd, KIND, quantity, usd } from '@/lib/format';
import type { Treasury } from '@/lib/types';
import { Button } from './ui';

const SERIES: [string, string][] = [['FIAT_PAYMENT', 'var(--s1)'], ['CRYPTO_WITHDRAWAL', 'var(--s2)'], ['CONVERSION', 'var(--s3)'], ['INVESTMENT_REDEMPTION', 'var(--s4)']];
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
function niceMax(v: number) {
  const p = 10 ** Math.floor(Math.log10(v || 1));
  return ([1, 2, 4, 5, 10].find((m) => m * p >= v) ?? 10) * p;
}

/** Settled value per day, stacked by type. Only settled transactions: pending money is not drawn as moved. */
export function ActivityChart({ activity }: { activity: Treasury['activity'] }) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  useEffect(() => {
    const o = new ResizeObserver(([e]) => setW(Math.max(280, e!.contentRect.width)));
    if (box.current) o.observe(box.current);
    return () => o.disconnect();
  }, [table]);
  const today = new Date();
  const days = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 29 + i)).toISOString().slice(0, 10));
  const rows = days.map((day) => {
    const parts = SERIES.map(([kind, color]) => ({ kind, color, usd: Number(activity.find((a) => a.day === day && a.kind === kind)?.usd ?? 0) }));
    return { day, parts, total: parts.reduce((s, p) => s + p.usd, 0) };
  });
  const used = SERIES.filter(([k]) => activity.some((a) => a.kind === k));
  const H = 200, L = 48, B = 22, T = 8;
  const max = niceMax(Math.max(...rows.map((r) => r.total)));
  const band = (w - L) / rows.length;
  const bar = Math.min(24, band * 0.7);
  const y = (v: number) => T + (H - T - B) * (1 - v / max);
  const h = hover === null ? null : rows[hover]!;
  return <div>
    <div className="mb-3 flex items-center justify-between gap-3"><ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">{used.length > 1 && used.map(([k, c]) => <li key={k} className="flex items-center gap-1.5"><span className="size-2.5 rounded-xs" style={{ background: c }} />{KIND[k]}</li>)}</ul><Button variant="ghost" onClick={() => setTable(!table)}>{table ? 'Show chart' : 'Show table'}</Button></div>
    {table ? <table className="w-full"><thead><tr className="text-left text-xs text-muted"><th className="py-1 font-medium">Day (UTC)</th>{used.map(([k]) => <th key={k} className="py-1 text-right font-medium">{KIND[k]}</th>)}</tr></thead><tbody>{rows.filter((r) => r.total).map((r) => <tr key={r.day} className="border-t border-line"><td className="py-1.5">{dayLabel(r.day)}</td>{used.map(([k]) => <td key={k} className="num py-1.5 text-right">{usd(String(r.parts.find((p) => p.kind === k)!.usd))}</td>)}</tr>)}</tbody></table>
      : <div ref={box} className="relative"><svg width={w} height={H} role="img" aria-label="Settled value per day over the last 30 days. A table view is available." onPointerLeave={() => setHover(null)}>
        {[0, 0.5, 1].map((f) => <g key={f}><line x1={L} x2={w} y1={y(max * f)} y2={y(max * f)} stroke="var(--line)" /><text x={L - 8} y={y(max * f) + 4} textAnchor="end" fontSize="11" fill="var(--muted)">{compactUsd(max * f)}</text></g>)}
        {rows.map((r, i) => {
          const x = L + band * i + (band - bar) / 2;
          let acc = 0;
          const visible = r.parts.filter((p) => p.usd > 0);
          return <g key={r.day}>
            {visible.map((p, j) => {
              const bottom = y(acc) - (j ? 2 : 0);
              acc += p.usd;
              const top = Math.min(y(acc), bottom - 1);
              const rad = j === visible.length - 1 ? Math.min(4, bar / 2, bottom - top) : 0;
              return <path key={p.kind} fill={p.color} opacity={hover === null || hover === i ? 1 : 0.45} d={`M${x},${bottom}V${top + rad}Q${x},${top} ${x + rad},${top}H${x + bar - rad}Q${x + bar},${top} ${x + bar},${top + rad}V${bottom}Z`} />;
            })}
            {(i % 7 === 1) && <text x={i === rows.length - 1 ? w : x + bar / 2} y={H - 6} textAnchor={i === rows.length - 1 ? 'end' : 'middle'} fontSize="11" fill="var(--muted)">{dayLabel(r.day)}</text>}
            <rect x={L + band * i} y={0} width={band} height={H - B} fill="transparent" onPointerEnter={() => setHover(i)} />
          </g>;
        })}</svg>
        {h && <div className="pointer-events-none absolute top-0 z-10 min-w-40 rounded-md border border-line bg-surface px-3 py-2 text-xs shadow-lg" style={hover! > 15 ? { right: w - (L + band * hover!) + 8 } : { left: L + band * (hover! + 1) + 8 }}><p className="font-medium">{dayLabel(h.day)}</p>{h.total ? h.parts.filter((p) => p.usd).map((p) => <p key={p.kind} className="mt-1 flex items-center justify-between gap-4"><span className="flex items-center gap-1.5"><span className="size-2 rounded-xs" style={{ background: p.color }} />{KIND[p.kind]}</span><span className="num">{usd(String(p.usd))}</span></p>) : <p className="mt-1 text-muted">Nothing settled</p>}</div>}
      </div>}
  </div>;
}

/** Share of the verified portfolio by asset. One measure, so one hue. */
export function Allocation({ rows }: { rows: Treasury['byAsset'] }) {
  const priced = rows.filter((r) => r.usdValue !== null).sort((a, b) => Number(b.usdValue) - Number(a.usdValue));
  const max = Math.max(...priced.map((r) => Number(r.usdValue)), 1);
  return <ul className="space-y-3">{priced.map((r) => <li key={r.asset} title={`${quantity(r.total, r.asset)} ${r.asset}`}><div className="mb-1 flex justify-between gap-3"><span className="font-medium">{r.asset} <span className="num font-normal text-muted">{quantity(r.total, r.asset)}</span></span><span className="num">{usd(r.usdValue)}</span></div><div className="h-2"><div className="h-2 min-w-0.5 rounded-r-sm" style={{ width: `${(Number(r.usdValue) / max) * 100}%`, background: 'var(--s1)' }} /></div></li>)}
    {rows.filter((r) => r.usdValue === null).map((r) => <li key={r.asset} className="text-muted">{r.asset} <span className="num">{quantity(r.total, r.asset)}</span>: no reference rate, so not valued</li>)}</ul>;
}
