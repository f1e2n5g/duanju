import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText, fieldErrors } from "../../api";
import { can, useSession } from "../../session";
import type { PodcastItem, PodcastRules, PostItem, PostRules, WeeklyIssue } from "../weekly";

/** 后台：每周必看排期（主题、统计区间、结算时间）、实时排名预览（二创榜 + 贴吧热帖榜）、不参加本期名单、往期、补结算贴吧榜 */
interface Rules { size: number; min_views: number; max_per_author: number; rewards: { rank1: number; rank2_3: number; rank4_10: number; rank11_plus: number }; posts: PostRules; podcasts?: PodcastRules }
interface Row { rank: number; content_id: string; title: string; author_name: string; views: number; watch_seconds: number; likes: number; points: number; available: boolean }
interface Detail {
  issue: WeeklyIssue; data_until?: string; items: Row[];
  exclusions: Array<{ content_id: string; reason: string; title: string | null; kind: string | null }>;
  entries: Array<{ content_id: string; title: string; author_name: string; publication_status: string; kind?: string }>;
  post_pending: boolean; post_items: PostItem[]; podcast_items?: PodcastItem[];
}
interface Plan { theme_title: string; theme_desc: string; theme_only: boolean; post_entry_only: boolean; start: string; end: string }

const fmt = (iso: string) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));
const mins = (s: number) => (s >= 60 ? `${Math.round(s / 60)} 分钟` : `${s} 秒`);
/** datetime-local（北京时间）⇄ ISO */
const toLocal = (iso: string) => new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 16);
const toIso = (v: string) => `${v}:00+08:00`;
function defaultPlan(): Plan {
  const now = Date.now();
  const bj = new Date(now + 8 * 3600_000);
  const ahead = (5 - bj.getUTCDay() + 7) % 7 || 7;
  const endDay = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() + ahead, 18 - 8));
  const start = new Date(endDay.getTime() - 7 * 86400_000);
  return { theme_title: "", theme_desc: "", theme_only: true, post_entry_only: false, start: toLocal(start.toISOString()), end: toLocal(endDay.toISOString()) };
}

function PlanForm({ initial, onSave, onCancel, submitLabel }: { initial: Plan; onSave: (p: Plan) => Promise<void>; onCancel: () => void; submitLabel: string }) {
  const [p, setP] = useState(initial);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  return (
    <form className="form stack" style={{ maxWidth: "none" }} onSubmit={async (e) => {
      e.preventDefault(); setFe({}); setErr(null);
      try { await onSave(p); } catch (e2) { setFe(fieldErrors(e2)); setErr(errorText(e2)); }
    }}>
      <div className="field"><label htmlFor="wt">主题（选填，最多 30 字）</label><input id="wt" maxLength={30} value={p.theme_title} placeholder="例如：最燃名场面混剪" onChange={(e) => setP({ ...p, theme_title: e.target.value })} />{fe.theme_title && <span className="err">{fe.theme_title}</span>}</div>
      <div className="field"><label htmlFor="wd">主题说明（选填，最多 300 字，前台与投稿页显示）</label><textarea id="wd" rows={2} maxLength={300} value={p.theme_desc} onChange={(e) => setP({ ...p, theme_desc: e.target.value })} /></div>
      <div className="field-row">
        <div className="field"><label htmlFor="ws">统计开始（北京时间）</label><input id="ws" type="datetime-local" value={p.start} onChange={(e) => setP({ ...p, start: e.target.value })} required />{fe.start_at && <span className="err">{fe.start_at}</span>}</div>
        <div className="field"><label htmlFor="we">结算并公布（北京时间）</label><input id="we" type="datetime-local" value={p.end} onChange={(e) => setP({ ...p, end: e.target.value })} required />{fe.end_at && <span className="err">{fe.end_at}</span>}</div>
      </div>
      <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={p.theme_only} disabled={!p.theme_title.trim()} onChange={(e) => setP({ ...p, theme_only: e.target.checked })} />只统计投稿时报名本期主题的作品（不勾选 = 所有二创都参加排名）</label>
      <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={p.post_entry_only} onChange={(e) => setP({ ...p, post_entry_only: e.target.checked })} />贴吧热帖榜只统计发帖时报名本期的帖子（不勾选 = 所有会员帖子都参加）</label>
      <small className="muted">观看人数按北京日期统计：从开始当天到结算当天。结算时间一到会自动结算、公布并发积分，之后不能再修改。</small>
      <div className="row">
        <button className="btn primary">{submitLabel}</button>
        <button type="button" className="btn ghost" onClick={onCancel}>取消</button>
        {err && <span className="err">{err}</span>}
      </div>
    </form>
  );
}

function Ranking({ rows, pending, onExclude }: { rows: Row[]; pending: boolean; onExclude?: (r: Row) => void }) {
  if (rows.length === 0) return <div className="empty compact">目前没有达到门槛的作品</div>;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>名次</th><th>作品</th><th>观看人数</th><th>观看时长</th><th>点赞</th><th>{pending ? "预计积分" : "积分"}</th>{onExclude && <th>管理</th>}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.content_id}>
              <td>{r.rank}</td>
              <td><Link to={`/posts/${r.content_id}`}>{r.title}</Link><br /><small>@{r.author_name}{!r.available ? " · 已下架" : ""}</small></td>
              <td>{r.views}</td><td>{mins(r.watch_seconds)}</td><td>{r.likes}</td><td>{r.points}</td>
              {onExclude && <td><button className="btn small ghost danger" onClick={() => onExclude(r)}>不参加本期</button></td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PostRanking({ rows, pending, onExclude }: { rows: PostItem[]; pending: boolean; onExclude?: (r: PostItem) => void }) {
  if (rows.length === 0) return <div className="empty compact">目前没有达到门槛的帖子</div>;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>名次</th><th>帖子</th><th>互动人数</th><th>点赞</th><th>评论</th><th>{pending ? "预计积分" : "积分"}</th>{onExclude && <th>管理</th>}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.content_id}>
              <td>{r.rank}</td>
              <td><Link to={`/community/p/${r.content_id}`}>{r.title}</Link><br /><small>@{r.author_name}{!r.available ? " · 已下架" : ""}</small></td>
              <td>{r.engaged}</td><td>{r.likes}</td><td>{r.comments}</td><td>{r.points}</td>
              {onExclude && <td><button className="btn small ghost danger" onClick={() => onExclude(r)}>不参加本期</button></td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PodcastRanking({ rows, pending, onExclude }: { rows: PodcastItem[]; pending: boolean; onExclude?: (r: { content_id: string; title: string }) => void }) {
  if (rows.length === 0) return <div className="empty compact">{pending ? "目前没有达到门槛的播客" : "这一期没有播客热播榜"}</div>;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>名次</th><th>节目</th><th>收听人次</th><th>{pending ? "预计积分" : "积分"}</th>{onExclude && <th>管理</th>}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.podcast_id}>
              <td>{r.rank}</td>
              <td><Link to={`/podcasts/${r.podcast_id}`}>{r.title}</Link><br /><small>@{r.author_name}{!r.available ? " · 已下架" : ""}</small></td>
              <td>{r.plays}</td><td>{r.points}</td>
              {onExclude && <td><button className="btn small ghost danger" onClick={() => onExclude({ content_id: r.podcast_id, title: r.title })}>不参加本期</button></td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AdminWeekly() {
  const { me } = useSession();
  const [d, setD] = useState<{ enabled: boolean; rules: Rules; issues: WeeklyIssue[] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [editing, setEditing] = useState<"new" | string | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const manage = !!me?.staff && (["all", "addon"].includes(me.staff.permissions["submission.review"]?.mode ?? "") || me.staff.permissions["weekly.manage"]?.mode === "all");

  const load = useCallback(async () => {
    try { setD((await api<NonNullable<typeof d>>("GET", "/admin/weekly")).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  const loadIssue = useCallback(async (id: string) => {
    try { setDetail((await api<Detail>("GET", `/admin/weekly/${id}`)).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!d) return;
    setOpen((o) => (o && d.issues.some((i) => i.id === o) ? o : d.issues[0]?.id ?? null));
  }, [d]);
  useEffect(() => {
    if (open) void loadIssue(open); else setDetail(null);
  }, [open, d, loadIssue]);

  if (!d) return <p className="muted">{msg?.text ?? "正在加载…"}</p>;
  const r = d.rules;
  const planned = d.issues.filter((i) => i.status === "planned");
  const published = d.issues.filter((i) => i.status === "published");
  const cur = detail?.issue;
  const pending = cur?.status === "planned";

  const save = async (p: Plan, id?: string) => {
    const body = { theme_title: p.theme_title.trim(), theme_desc: p.theme_desc.trim(), theme_only: p.theme_only && !!p.theme_title.trim(), post_entry_only: p.post_entry_only, start_at: toIso(p.start), end_at: toIso(p.end) };
    const res = id ? await api<{ id: string }>("PATCH", `/admin/weekly/${id}`, body) : await api<{ id: string }>("POST", "/admin/weekly", body);
    setEditing(null); setOpen(res.data.id); setMsg({ kind: "ok", text: id ? "已更新排期" : "已安排新一期" }); await load();
  };
  const remove = async (i: WeeklyIssue) => {
    if (!confirm(`取消第 ${i.issue_no} 期${i.theme_title ? `「${i.theme_title}」` : ""}的排期？报名记录会一起清除（作品本身不受影响）。`)) return;
    try { await api("DELETE", `/admin/weekly/${i.id}`); setOpen(null); setMsg({ kind: "ok", text: "已取消排期" }); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  const settlePosts = async () => {
    if (!cur) return;
    const n = detail?.post_items.length ?? 0;
    const total = detail?.post_items.reduce((a, x) => a + x.points, 0) ?? 0;
    if (!confirm(`补结算第 ${cur.issue_no} 期贴吧热帖榜？\n按上面的名单公布 ${n} 帖，发放共 ${total} 积分并通知作者。每期只能结算一次，之后不能修改。`)) return;
    try {
      const r = await api<{ items: number; rewarded: number }>("POST", `/admin/weekly/${cur.id}/settle-posts`, { reason: "贴吧热帖榜上线，补结算本期" });
      setMsg({ kind: "ok", text: `已公布贴吧热帖榜 ${r.data.items} 帖，${r.data.rewarded} 帖获得积分` });
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  const exclude = async (row: { content_id: string; title: string }) => {
    if (!cur) return;
    const reason = prompt(`《${row.title}》不参加第 ${cur.issue_no} 期排名？\n请填写原因（写入操作记录）：`, "疑似刷量");
    if (!reason) return;
    try { await api("POST", `/admin/weekly/${cur.id}/exclusions`, { content_id: row.content_id, reason }); setMsg({ kind: "ok", text: "已移出本期排名" }); await loadIssue(cur.id); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  const excludeOffTheme = async (row: { content_id: string; title: string }) => {
    if (!cur) return;
    const reason = prompt(`《${row.title}》不符合本期主题「${cur.theme_title}」？\n请填写原因（会通知作者，作品照常公开）：`, "内容与本期主题不符");
    if (!reason?.trim()) return;
    try { await api("POST", `/admin/weekly/${cur.id}/exclusions`, { content_id: row.content_id, reason: reason.trim() }); setMsg({ kind: "ok", text: "已移出本期排名，并通知作者" }); await loadIssue(cur.id); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  const restore = async (contentId: string) => {
    if (!cur) return;
    try { await api("DELETE", `/admin/weekly/${cur.id}/exclusions/${contentId}`); await loadIssue(cur.id); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };

  return (
    <div className="stack">
      <h1>每周必看</h1>
      <p className="muted">
        每一期可设主题、统计开始时间与结算时间；结算时间一到自动结算、在前台「每周必看」公布，并给上榜作者发积分和通知。没有排期时，系统会自动补一期「每周五 18:00 结算、不限主题」。
        当前：{d.enabled ? "已开启" : "已关闭"}；每期 {r.size} 件，至少 {r.min_views} 人观看，同一作者最多 {r.max_per_author} 件；积分 第 1 名 {r.rewards.rank1}、第 2–3 名 {r.rewards.rank2_3}、第 4–10 名 {r.rewards.rank4_10}、第 11 名起 {r.rewards.rank11_plus}。
        贴吧热帖榜：{r.posts.enabled ? `已开启；每期 ${r.posts.size} 帖，至少 ${r.posts.min_engaged} 位会员点赞或评论，同一作者最多 ${r.posts.max_per_author} 帖；积分 第 1 名 ${r.posts.rewards.rank1}、第 2–3 名 ${r.posts.rewards.rank2_3}、第 4–10 名 ${r.posts.rewards.rank4_10}、第 11 名起 ${r.posts.rewards.rank11_plus}。` : "已关闭。"}
        {r.podcasts && <> 播客热播榜：{r.podcasts.enabled ? `已开启（不限主题）；每期 ${r.podcasts.size} 期节目，至少 ${r.podcasts.min_plays} 人次收听，同一作者最多 ${r.podcasts.max_per_author} 期；积分 第 1 名 ${r.podcasts.rewards.rank1}、第 2–3 名 ${r.podcasts.rewards.rank2_3}、第 4–10 名 ${r.podcasts.rewards.rank4_10}、第 11 名起 ${r.podcasts.rewards.rank11_plus}。` : "已关闭。"}</>}
        {can(me, "settings.community") && <> 名额与积分在 <Link to="/admin/settings">站点设置 › 每周必看（二创 / 贴吧 / 播客）</Link> 调整。</>}
      </p>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>排期</h2>
          {manage && editing !== "new" && <button className="btn small primary" onClick={() => setEditing("new")}>安排新一期</button>}
        </div>
        {editing === "new" && <PlanForm initial={defaultPlan()} submitLabel="安排" onCancel={() => setEditing(null)} onSave={(p) => save(p)} />}
        {planned.length === 0 ? <div className="empty compact">还没有排期</div> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>期数</th><th>主题</th><th>统计开始</th><th>结算公布</th><th>报名</th>{manage && <th>管理</th>}</tr></thead>
              <tbody>
                {planned.map((i) => (
                  <tr key={i.id} style={open === i.id ? { background: "var(--raised)" } : undefined}>
                    <td><button className="btn small ghost" onClick={() => setOpen(i.id)}>第 {i.issue_no} 期</button></td>
                    <td>{i.theme_title || <span className="muted">不限主题</span>}{i.theme_only && <><br /><small className="muted">只统计报名作品</small></>}{i.post_entry_only && <><br /><small className="muted">贴吧只统计报名帖子</small></>}</td>
                    <td>{fmt(i.start_at)}</td><td>{fmt(i.end_at)}</td><td>{i.entry_count ?? 0}</td>
                    {manage && <td className="row" style={{ gap: 6 }}><button className="btn small" onClick={() => { setOpen(i.id); setEditing(i.id); }}>修改</button><button className="btn small ghost danger" onClick={() => void remove(i)}>取消</button></td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {editing && editing !== "new" && (() => {
          const i = planned.find((x) => x.id === editing);
          return i ? <PlanForm key={i.id} initial={{ theme_title: i.theme_title, theme_desc: i.theme_desc, theme_only: i.theme_only, post_entry_only: i.post_entry_only, start: toLocal(i.start_at), end: toLocal(i.end_at) }} submitLabel={`保存第 ${i.issue_no} 期`} onCancel={() => setEditing(null)} onSave={(p) => save(p, i.id)} /> : null;
        })()}
      </section>

      {cur && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>第 {cur.issue_no} 期{cur.theme_title ? ` · ${cur.theme_title}` : ""}{pending ? "（实时预览）" : ""}</h2>
          <p className="muted">
            统计 {cur.period_start} 至 {cur.period_end}{pending && detail?.data_until ? `（目前数据到 ${detail.data_until}）` : ""} ·{" "}
            {pending ? `${fmt(cur.end_at)} 自动结算公布，名单还会变动` : `${fmt(cur.published_at!)} 已公布并发放积分`}
            {!pending && <> · <Link to={`/weekly/${cur.id}`}>查看前台页面</Link></>}
          </p>
          <h3 style={{ margin: 0 }}>二创观看榜</h3>
          <Ranking rows={detail!.items} pending={pending} onExclude={pending && manage ? (row) => void exclude(row) : undefined} />
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h3 style={{ margin: 0 }}>贴吧热帖榜{detail!.post_pending ? (pending ? "（实时预览）" : "（未结算 · 预览）") : ""}</h3>
            {!pending && detail!.post_pending && manage && <button className="btn small primary" onClick={() => void settlePosts()}>补结算贴吧榜并发积分</button>}
          </div>
          {!pending && detail!.post_pending && <small className="muted">这一期公布时还没有贴吧热帖榜。下面是按本期原统计时间（{fmt(cur.start_at)} – {fmt(cur.end_at)}）的点赞、评论记录算出的名单，可先移出刷量帖子再补结算。</small>}
          {!d.rules.posts.enabled && detail!.post_pending && pending && <small className="muted">贴吧热帖榜已关闭，本期结算时不会统计帖子。</small>}
          <PostRanking rows={detail!.post_items} pending={detail!.post_pending} onExclude={detail!.post_pending && manage ? (row) => void exclude(row) : undefined} />
          <h3 style={{ margin: 0 }}>播客热播榜{pending ? "（实时预览）" : ""}</h3>
          {pending && d.rules.podcasts && !d.rules.podcasts.enabled && <small className="muted">播客热播榜已关闭，本期结算时不会统计播客。</small>}
          <PodcastRanking rows={detail!.podcast_items ?? []} pending={pending} onExclude={pending && manage ? (row) => void exclude(row) : undefined} />
          {(pending || detail!.post_pending) && detail!.exclusions.length > 0 && (
            <div className="stack">
              <h3 style={{ margin: 0 }}>不参加本期（{detail!.exclusions.length}）</h3>
              <ul className="list">
                {detail!.exclusions.map((x) => <li key={x.content_id}><span><Link to={`${x.kind === "post" ? "/community/p/" : x.kind === "podcast" ? "/podcasts/" : "/posts/"}${x.content_id}`}>{x.title ?? x.content_id}</Link> <small className="muted">{x.kind === "post" ? "帖子 · " : x.kind === "podcast" ? "播客 · " : ""}原因：{x.reason}</small></span>{manage && (pending || x.kind === "post") && <button className="btn small ghost" onClick={() => void restore(x.content_id)}>恢复</button>}</li>)}
              </ul>
            </div>
          )}
          {pending && (cur.theme_title || detail!.entries.length > 0) && (
            <details>
              <summary>已报名（二创 {detail!.entries.filter((e) => e.kind !== "post").length} · 帖子 {detail!.entries.filter((e) => e.kind === "post").length}）</summary>
              {detail!.entries.length === 0 ? <p className="muted">还没有作品报名</p> : (
                <ul className="list">{detail!.entries.map((e) => <li key={e.content_id}><span><Link to={`${e.kind === "post" ? "/community/p/" : "/posts/"}${e.content_id}`}>{e.title}</Link> <small className="muted">{e.kind === "post" ? "帖子 · " : ""}@{e.author_name} · {e.publication_status === "published" ? "已公开" : "未公开"}</small></span>{manage && (detail!.exclusions.some((x) => x.content_id === e.content_id) ? <small className="muted">已移出</small> : <button className="btn small ghost" onClick={() => void excludeOffTheme(e)}>不符主题，移出</button>)}</li>)}</ul>
              )}
            </details>
          )}
        </section>
      )}

      <section className="card stack">
        <h2 style={{ margin: 0 }}>往期</h2>
        {published.length === 0 ? <div className="empty compact">还没有公布过</div> : (
          <div className="chips" role="group" aria-label="往期">
            {published.map((i) => <button key={i.id} className="chip" aria-pressed={open === i.id} onClick={() => setOpen(i.id)}>第 {i.issue_no} 期{i.theme_title ? ` · ${i.theme_title}` : ""}</button>)}
          </div>
        )}
      </section>
    </div>
  );
}
