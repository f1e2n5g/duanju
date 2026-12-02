import { Fragment, useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { extraLabel } from "../../labels";

interface LiveData {
  generated_at: string;
  window_seconds: number;
  online: number;
  members: number;
  guests: number;
  staff: number;
  watching: number;
  pages: Array<{ page: string; n: number }>;
  watching_list: Array<{ content_id: string; kind: string; extra_type: string | null; series_id: string | null; series_title: string | null; episode_no: number | null; title: string | null; n: number }>;
  today: { peak_online: number; peak_at: string | null; samples: Array<{ t: string; online: number; members: number; watching: number }> };
  peak_7d: { online: number; watching: number };
}

const PAGE: Record<string, string> = { home: "首页", watch: "播放页（未在播放）", series: "剧集页", novels: "小说", discover: "二创", community: "贴吧", following: "追剧", me: "我的", rewards: "积分商城", other: "其他页面" };
const REFRESH_MS = 20_000;
const hm = (s: string | null) => (s ? new Date(s).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit" }) : "—");

/** 今日在线走势（每 5 分钟一点）：紫线在线、红线正在看剧 */
function Trend({ s, now }: { s: LiveData["today"]["samples"]; now: string }) {
  if (s.length < 2) return <p className="muted" style={{ margin: 0 }}>走势每 5 分钟记录一次，稍后就会出现。</p>;
  const W = 600, H = 90;
  const max = Math.max(1, ...s.map((x) => x.online));
  // 北京时间今天 00:00
  const dayStart = Math.floor((new Date(now).getTime() + 8 * 3_600_000) / 86_400_000) * 86_400_000 - 8 * 3_600_000;
  const x = (t: string) => ((new Date(t).getTime() - dayStart) / 86_400_000) * W;
  const path = (k: "online" | "watching") => s.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${(H - (p[k] / max) * (H - 6)).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H + 16}`} width="100%" role="img" aria-label="今日在线走势">
      {[0, 6, 12, 18, 24].map((h) => (
        <g key={h}>
          <line x1={(h / 24) * W} x2={(h / 24) * W} y1={0} y2={H} stroke="currentColor" opacity=".12" />
          <text x={Math.min(W - 14, (h / 24) * W + 2)} y={H + 13} fontSize="11" fill="currentColor" opacity=".6">{h}:00</text>
        </g>
      ))}
      <text x={2} y={11} fontSize="11" fill="currentColor" opacity=".6">{max}</text>
      <path d={path("online")} fill="none" stroke="var(--accent)" strokeWidth="2" />
      <path d={path("watching")} fill="none" stroke="#ff4d63" strokeWidth="1.5" strokeDasharray="4 3" />
    </svg>
  );
}

export function LiveNow() {
  const [d, setD] = useState<LiveData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    if (document.visibilityState !== "visible") return;
    api<LiveData>("GET", "/admin/live").then((r) => { setD(r.data); setErr(null); }).catch((e) => setErr(errorText(e)));
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    document.addEventListener("visibilitychange", load);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", load); };
  }, [load]);

  const head = (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
      <h2 style={{ margin: 0 }}><span className="live-dot" aria-hidden="true" />即时在线</h2>
      {d && <small className="muted">每 20 秒自动更新 · 更新于 {hm(d.generated_at)} · <button type="button" className="btn small" onClick={load}>刷新</button></small>}
    </div>
  );
  if (err && !d) return <section className="card stack">{head}<div className="alert error" role="alert">{err}</div></section>;
  if (!d) return <section className="card stack">{head}<p className="muted">正在加载…</p></section>;

  // 按作品分组
  const groups = new Map<string, { title: string; n: number; rows: LiveData["watching_list"] }>();
  for (const r of d.watching_list) {
    const k = r.kind === "fan_work" ? "__fan" : r.series_id ?? "__none";
    const g = groups.get(k) ?? { title: r.kind === "fan_work" ? "粉丝二创" : r.series_title ?? "未归类", n: 0, rows: [] };
    g.n += r.n;
    g.rows.push(r);
    groups.set(k, g);
  }
  const label = (r: LiveData["watching_list"][number]) =>
    r.kind === "official_episode" && r.episode_no ? `第 ${r.episode_no} 集${r.title ? ` · ${r.title}` : ""}` : r.kind === "official_extra" ? `${extraLabel(r.extra_type)} · ${r.title ?? ""}` : r.title ?? "—";

  return (
    <section className="card stack">
      {head}
      <div className="grid">
        <div className="card stat"><span className="muted">当前在线</span><b>{d.online}</b></div>
        <div className="card stat"><span className="muted">会员 / 游客</span><b>{d.members} <small className="muted" style={{ fontSize: 16 }}>/ {d.guests}</small></b></div>
        <div className="card stat"><span className="muted">正在看剧</span><b>{d.watching}</b></div>
        <div className="card stat"><span className="muted">今日峰值</span><b>{d.today.peak_online} <small className="muted" style={{ fontSize: 13 }}>{hm(d.today.peak_at)}</small></b></div>
        <div className="card stat"><span className="muted">近 7 天峰值</span><b>{d.peak_7d.online}</b></div>
      </div>
      <Trend s={d.today.samples} now={d.generated_at} />
      <small className="muted"><i style={{ color: "var(--accent)" }}>━</i> 在线 　<i style={{ color: "#ff4d63" }}>┅</i> 正在看剧</small>

      <div className="table-wrap">
        <table>
          <thead><tr><th>正在观看</th><th style={{ width: 90, textAlign: "right" }}>人数</th></tr></thead>
          <tbody>
            {groups.size === 0 && <tr><td colSpan={2} className="muted">现在没有人在看影片</td></tr>}
            {[...groups.values()].sort((a, b) => b.n - a.n).map((g) => (
              <Fragment key={g.title}>
                <tr style={{ background: "var(--soft)" }}><td><b>{g.title}</b></td><td style={{ textAlign: "right" }}><b>{g.n}</b></td></tr>
                {g.rows.map((r) => (
                  <tr key={r.content_id}><td style={{ paddingLeft: 24 }}>{r.kind === "fan_work" ? <Link to={`/posts/${r.content_id}`}>{label(r)}</Link> : label(r)}</td><td style={{ textAlign: "right" }}>{r.n}</td></tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {d.pages.length > 0 && (
        <div>
          <b>没在看影片的人在哪里</b>
          <div className="row" style={{ marginTop: 6 }}>
            {d.pages.map((p) => <span key={p.page} className="tag">{PAGE[p.page] ?? p.page} {p.n}</span>)}
          </div>
        </div>
      )}
      <small className="muted">
        口径：最近 {Math.round(d.window_seconds / 60 * 10) / 10} 分钟内打开着网站前台的人（页面在背景或已关闭就不算），同一人开多个分页只算一次。
        正在看剧＝最近 1 分钟内播放器仍在续签的人。后台页面不计入；在线的工作人员 {d.staff} 位（已包含在会员里）。
      </small>
    </section>
  );
}
