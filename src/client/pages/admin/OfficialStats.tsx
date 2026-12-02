import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";

interface Item { content_id: string; kind: "official_episode" | "official_extra"; series_id: string | null; series_title: string | null; episode_no: number | null; title: string | null; publication_status: string; published_at: string | null; duration_ms: number | null; views: number; views_range: number; shares: number; likes: number; comments: number; starters: number; completions: number; completions_range: number; watch_seconds: number; watch_seconds_range: number }
interface Series { series_id: string; series_title: string; episodes: number; extras: number; views: number; views_range: number; watch_seconds: number; watch_seconds_range: number; completions: number; starters: number; likes: number; comments: number; shares: number; follows: number; follows_range: number }
interface Data { days: number; since: string; totals: { views: number; views_range: number; watch_seconds: number; watch_seconds_range: number; completions: number; completions_range: number; starters: number }; trend: Array<{ day: string; views: number; watch_seconds: number; completions: number }> | null; series: Series[]; items: Item[]; notes: Record<string, string> }

const hours = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} 小时` : `${Math.round(s / 60)} 分钟`);
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");
const STATUS: Record<string, string> = { published: "已上线", suspended: "已下架", archived: "已归档", unpublished: "未发布", scheduled: "已排程" };
type SortKey = "views_range" | "views" | "watch_seconds_range" | "completion" | "likes" | "comments";

export function AdminOfficialStats() {
  const [days, setDays] = useState(30);
  const [d, setD] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [series, setSeries] = useState<string>("");
  const [sort, setSort] = useState<SortKey>("views_range");
  const [metric, setMetric] = useState<"views" | "watch_seconds" | "completions">("views");
  const load = useCallback(async () => {
    try { setD((await api<Data>("GET", `/admin/analytics/official?days=${days}`)).data); } catch (e) { setErr(errorText(e)); }
  }, [days]);
  useEffect(() => { setD(null); void load(); }, [load]);

  if (!d) return <p className="muted">{err ?? "正在加载…"}</p>;
  const t = d.totals;
  const items = d.items
    .filter((i) => !series || (i.series_id ?? "_none") === series)
    .slice()
    .sort((a, b) => (sort === "completion" ? b.completions / Math.max(1, b.starters) - a.completions / Math.max(1, a.starters) : (b[sort] as number) - (a[sort] as number)));
  const max = Math.max(1, ...(d.trend ?? []).map((x) => x[metric]));

  return (
    <div className="stack">
      <h1>官方作品数据</h1>
      <p className="muted">官方正片与花絮的观看数据（不含二创，二创见“二创数据”）。{d.notes.views}；{d.notes.watch_time}。</p>
      <div className="row">
        {[7, 30, 90].map((n) => <button key={n} className={`btn small ${days === n ? "primary" : ""}`} onClick={() => setDays(n)}>近 {n} 天</button>)}
        <small className="muted">自 {d.since} 起（北京时间）</small>
      </div>
      {err && <div className="alert error">{err}</div>}

      <div className="row" style={{ alignItems: "stretch" }}>
        {[
          ["观看次数", `${t.views_range}`, `累计 ${t.views}`],
          ["观看时长", hours(t.watch_seconds_range), `累计 ${hours(t.watch_seconds)}`],
          ["看完", `${t.completions_range} 次`, `累计 ${t.completions}`],
          ["完播率（累计）", pct(t.completions, t.starters), `开始观看 ${t.starters} 人次`],
        ].map(([a, b, c]) => (
          <div key={a} className="card" style={{ flex: "1 1 160px", minWidth: 150 }}>
            <small className="muted">{a}（近 {d.days} 天）</small>
            <div style={{ fontSize: 26, fontWeight: 700, margin: "4px 0" }}>{b}</div>
            <small className="muted">{c}</small>
          </div>
        ))}
      </div>

      {d.trend && (
        <section className="card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>每日趋势</h2>
            <div className="row">
              {([["views", "观看"], ["watch_seconds", "时长"], ["completions", "看完"]] as const).map(([k, v]) => <button key={k} className={`btn small ${metric === k ? "primary" : ""}`} onClick={() => setMetric(k)}>{v}</button>)}
            </div>
          </div>
          <div role="img" aria-label="每日趋势图" style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 160, marginTop: 12 }}>
            {d.trend.map((x) => (
              <div key={x.day} title={`${x.day}：${metric === "watch_seconds" ? hours(x.watch_seconds) : x[metric]}`} style={{ flex: 1, minWidth: 2, height: `${Math.max(1, (x[metric] / max) * 100)}%`, background: "var(--accent)", opacity: x[metric] ? 0.9 : 0.15, borderRadius: "3px 3px 0 0" }} />
            ))}
          </div>
          <div className="row" style={{ justifyContent: "space-between" }}><small className="muted">{d.trend[0]?.day}</small><small className="muted">最高 {metric === "watch_seconds" ? hours(max) : max}</small><small className="muted">{d.trend[d.trend.length - 1]?.day}</small></div>
        </section>
      )}

      <section className="card">
        <h2>按作品</h2>
        {d.series.length === 0 ? <p className="muted">还没有上线的官方内容</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>作品</th><th>集 / 花絮</th><th>观看（近 {d.days} 天 / 累计）</th><th>观看时长</th><th>完播率</th><th>追剧（新增 / 累计）</th><th>点赞</th><th>评论</th><th>分享</th></tr></thead>
              <tbody>{d.series.map((s) => (
                <tr key={s.series_id} style={{ cursor: "pointer" }} onClick={() => setSeries(series === s.series_id ? "" : s.series_id)}>
                  <td><b>{s.series_title}</b>{series === s.series_id && <span className="tag accent" style={{ marginLeft: 6 }}>筛选中</span>}</td>
                  <td>{s.episodes} / {s.extras}</td>
                  <td>{s.views_range} / {s.views}</td>
                  <td>{hours(s.watch_seconds_range)} / {hours(s.watch_seconds)}</td>
                  <td>{pct(s.completions, s.starters)}</td>
                  <td>{s.follows_range} / {s.follows}</td>
                  <td>{s.likes}</td><td>{s.comments}</td><td>{s.shares}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        <small className="muted">点一行可只看该作品的单集数据。</small>
      </section>

      <section className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>按单集{series && "（已筛选）"}</h2>
          <label className="row small-field" style={{ gap: 6 }}>排序
            <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} style={{ maxWidth: 180 }}>
              <option value="views_range">近期观看</option><option value="views">累计观看</option><option value="watch_seconds_range">近期观看时长</option>
              <option value="completion">完播率</option><option value="likes">点赞</option><option value="comments">评论</option>
            </select>
          </label>
        </div>
        {items.length === 0 ? <p className="muted">暂无数据</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>单集</th><th>状态</th><th>观看（近期 / 累计）</th><th>观看时长（近期 / 累计）</th><th>人均时长</th><th>看完 / 开始</th><th>完播率</th><th>点赞</th><th>评论</th><th>分享</th></tr></thead>
              <tbody>{items.map((i) => (
                <tr key={i.content_id}>
                  <td><Link to={`/admin/contents/${i.content_id}`}>{i.kind === "official_episode" && i.episode_no ? `第 ${i.episode_no} 集 ` : "花絮 "}{i.title}</Link><br /><small className="muted">{i.series_title}</small></td>
                  <td>{STATUS[i.publication_status] ?? i.publication_status}</td>
                  <td>{i.views_range} / {i.views}</td>
                  <td>{hours(i.watch_seconds_range)} / {hours(i.watch_seconds)}</td>
                  <td>{i.starters ? hours(Math.round(i.watch_seconds / i.starters)) : "—"}</td>
                  <td>{i.completions} / {i.starters}</td>
                  <td>{i.kind === "official_episode" ? pct(i.completions, i.starters) : "—"}</td>
                  <td>{i.likes}</td><td>{i.comments}</td><td>{i.shares}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
