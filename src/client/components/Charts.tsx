/**
 * 轻量 SVG 图表（后台统计用，不依赖图表库）：
 * - ComboChart：每日堆叠柱 + 折线（双纵轴）
 * - Donut：占比环形图
 * - HBars：横向排行条
 * 每根柱 / 每个点都带 <title>，鼠标悬停或长按可看具体数字。
 */
export interface Series { key: string; label: string; color: string }

const W = 720;
const H = 240;
const PAD = { l: 44, r: 52, t: 14, b: 30 };

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

export function ComboChart<T extends Record<string, number | string>>({
  data, xKey, bars, line, fmtBar = (n) => String(n), fmtLine = (n) => String(n), xFmt = (s) => s, shade, label,
}: {
  data: T[]; xKey: keyof T; bars: Series[]; line?: Series; fmtBar?: (n: number) => string; fmtLine?: (n: number) => string;
  xFmt?: (s: string) => string; shade?: (x: string) => boolean; label: string;
}) {
  const n = Math.max(1, data.length);
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const step = iw / n;
  const bw = Math.max(2, Math.min(28, step * 0.62));
  const totals = data.map((d) => bars.reduce((a, b) => a + Number(d[b.key] ?? 0), 0));
  const bmax = niceMax(Math.max(0, ...totals));
  const lmax = line ? niceMax(Math.max(0, ...data.map((d) => Number(d[line.key] ?? 0)))) : 1;
  const y = (v: number, max: number) => PAD.t + ih - (v / max) * ih;
  const every = Math.ceil(n / 10);
  const pts = line ? data.map((d, i) => `${PAD.l + step * i + step / 2},${y(Number(d[line.key] ?? 0), lmax)}`).join(" ") : "";
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
        {[0, 0.25, 0.5, 0.75, 1].map((f) => (
          <g key={f}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(bmax * f, bmax)} y2={y(bmax * f, bmax)} className="chart-grid" />
            {f % 0.5 === 0 && <text x={PAD.l - 6} y={y(bmax * f, bmax) + 4} textAnchor="end" className="chart-axis">{fmtBar(bmax * f)}</text>}
            {line && f % 0.5 === 0 && <text x={W - PAD.r + 6} y={y(lmax * f, lmax) + 4} className="chart-axis" fill={line.color}>{fmtLine(lmax * f)}</text>}
          </g>
        ))}
        {shade && data.map((d, i) => shade(String(d[xKey])) && <rect key={`s${i}`} x={PAD.l + step * i} y={PAD.t} width={step} height={ih} className="chart-shade" />)}
        {data.map((d, i) => {
          let acc = 0;
          const x = PAD.l + step * i + (step - bw) / 2;
          const tip = `${xFmt(String(d[xKey]))}\n${bars.map((b) => `${b.label}：${fmtBar(Number(d[b.key] ?? 0))}`).join("\n")}${line ? `\n${line.label}：${fmtLine(Number(d[line.key] ?? 0))}` : ""}`;
          return (
            <g key={i}>
              <title>{tip}</title>
              <rect x={PAD.l + step * i} y={PAD.t} width={step} height={ih} fill="transparent" />
              {bars.map((b) => {
                const v = Number(d[b.key] ?? 0);
                if (!v) return null;
                const y1 = y(acc + v, bmax);
                const h = y(acc, bmax) - y1;
                acc += v;
                return <rect key={b.key} x={x} y={y1} width={bw} height={Math.max(1, h)} rx={2} fill={b.color} />;
              })}
              {i % every === 0 && <text x={PAD.l + step * i + step / 2} y={H - 10} textAnchor="middle" className="chart-axis">{xFmt(String(d[xKey]))}</text>}
            </g>
          );
        })}
        {line && (
          <>
            <polyline points={pts} fill="none" stroke={line.color} strokeWidth={2} strokeLinejoin="round" />
            {data.map((d, i) => Number(d[line.key] ?? 0) > 0 && <circle key={i} cx={PAD.l + step * i + step / 2} cy={y(Number(d[line.key]), lmax)} r={3} fill={line.color} />)}
          </>
        )}
      </svg>
      <figcaption className="chart-legend">
        {bars.map((b) => <span key={b.key}><i style={{ background: b.color }} />{b.label}</span>)}
        {line && <span><i className="line" style={{ background: line.color }} />{line.label}（右轴）</span>}
      </figcaption>
    </figure>
  );
}

export function Donut({ items, title, fmt = (n) => String(n), center }: { items: Array<{ label: string; value: number; color: string }>; title: string; fmt?: (n: number) => string; center?: string }) {
  const total = items.reduce((a, b) => a + b.value, 0);
  const R = 42;
  const C = 2 * Math.PI * R;
  let off = 0;
  return (
    <figure className="donut">
      <figcaption><b>{title}</b></figcaption>
      <div className="donut-body">
        <svg viewBox="0 0 110 110" role="img" aria-label={`${title}：${items.map((x) => `${x.label} ${fmt(x.value)}`).join("，")}`}>
          <circle cx={55} cy={55} r={R} fill="none" className="donut-track" strokeWidth={14} />
          {total > 0 && items.map((x) => {
            const len = (x.value / total) * C;
            const el = <circle key={x.label} cx={55} cy={55} r={R} fill="none" stroke={x.color} strokeWidth={14} strokeDasharray={`${len} ${C - len}`} strokeDashoffset={-off} transform="rotate(-90 55 55)"><title>{`${x.label}：${fmt(x.value)}（${Math.round((x.value / total) * 100)}%）`}</title></circle>;
            off += len;
            return el;
          })}
          <text x={55} y={60} textAnchor="middle" className="donut-center">{center ?? fmt(total)}</text>
        </svg>
        <ul className="donut-legend">
          {items.length === 0 ? <li className="muted">暂无数据</li> : items.map((x) => (
            <li key={x.label}><i style={{ background: x.color }} />{x.label}<b>{fmt(x.value)}</b><small className="muted">{total ? `${Math.round((x.value / total) * 100)}%` : ""}</small></li>
          ))}
        </ul>
      </div>
    </figure>
  );
}

export function HBars({ items, fmt = (n) => String(n), color = "var(--accent)" }: { items: Array<{ label: string; sub?: string; value: number; extra?: string }>; fmt?: (n: number) => string; color?: string }) {
  const max = Math.max(1, ...items.map((x) => x.value));
  if (items.length === 0) return <p className="muted">暂无数据</p>;
  return (
    <ol className="hbars">
      {items.map((x, i) => (
        <li key={i}>
          <span className="hbars-label ellipsis" title={x.label}>{x.label}{x.sub && <small className="muted"> {x.sub}</small>}</span>
          <span className="hbars-track"><i style={{ width: `${(x.value / max) * 100}%`, background: color }} /></span>
          <b>{fmt(x.value)}</b>
          {x.extra && <small className="muted hbars-extra">{x.extra}</small>}
        </li>
      ))}
    </ol>
  );
}
