import { PollStrip } from "./polls";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api, ApiError, errorText } from "../api";
import { useSession } from "../session";

/** 「wkkw 每周必看」：后台排期的每一期（可设主题），结算时间一到公布二创观看人数榜，上榜作者获得积分 */
interface Rewards { rank1: number; rank2_3: number; rank4_10: number; rank11_plus: number }
export interface PostRules { enabled: boolean; size: number; min_engaged: number; max_per_author: number; rewards: Rewards }
export interface PodcastRules { enabled: boolean; size: number; min_plays: number; max_per_author: number; rewards: Rewards }
interface Rules { size: number; min_views: number; max_per_author: number; rewards: Rewards; posts: PostRules; podcasts?: PodcastRules }
/** 播客热播榜条目：plays = 统计期内收听人次（同一听众每天每期 1 次） */
export interface PodcastItem { podcast_id: string; rank: number; title: string; author_name: string; plays: number; points: number; available: boolean; has_cover: boolean }
export interface WeeklyIssue { id: string; issue_no: number; status: string; theme_title: string; theme_desc: string; theme_only: boolean; start_at: string; end_at: string; period_start: string; period_end: string; published_at: string | null; item_count: number; post_settled_at: string | null; post_item_count: number; post_entry_only: boolean; entry_count?: number }
interface Item { content_id: string; rank: number; title: string; author_name: string; views: number; likes: number; points: number; available: boolean }
/** 贴吧热帖榜条目：engaged = 统计期内点赞或评论的不同会员数 */
export interface PostItem { content_id: string; rank: number; title: string; author_name: string; engaged: number; likes: number; comments: number; points: number; available: boolean; image_ids?: string[]; image_count?: number }

const postImg = (id: string) => `/api/v1/community/media/${id}`;
const hideBroken = (e: React.SyntheticEvent<HTMLImageElement>) => { e.currentTarget.style.visibility = "hidden"; };

function PodcastList({ items }: { items: PodcastItem[] }) {
  return (
    <ol className="weekly-list">
      {items.map((it) => {
        const body = (
          <>
            <span className={`weekly-rank${it.rank <= 3 ? ` top top${it.rank}` : ""}`} aria-label={`第 ${it.rank} 名`}>{it.rank}</span>
            <span className="weekly-cover square">
              {!it.available ? <span className="weekly-gone">已下架</span> : it.has_cover ? <img src={`/api/v1/podcasts/${it.podcast_id}/cover`} alt="" loading="lazy" decoding="async" onError={hideBroken} /> : <span className="weekly-gone">播客</span>}
            </span>
            <span className="weekly-info">
              <b>{it.title}</b>
              <small>@{it.author_name}</small>
              <small className="muted">{it.plays} 人次收听</small>
            </span>
            {it.points > 0 && <span className="weekly-points">+{it.points}<small>积分</small></span>}
          </>
        );
        return <li key={it.podcast_id}>{it.available ? <Link className="weekly-item" to={`/podcasts/${it.podcast_id}`}>{body}</Link> : <div className="weekly-item disabled">{body}</div>}</li>;
      })}
    </ol>
  );
}

/** 贴吧热帖榜：每帖首图做封面；前三名再展开最多 4 张图 */
function PostList({ items }: { items: PostItem[] }) {
  return (
    <ol className="weekly-list">
      {items.map((it) => {
        const imgs = it.available ? it.image_ids ?? [] : [];
        const more = (it.image_count ?? 0) - imgs.length;
        const body = (
          <>
            <span className={`weekly-rank${it.rank <= 3 ? ` top top${it.rank}` : ""}`} aria-label={`第 ${it.rank} 名`}>{it.rank}</span>
            <span className="weekly-cover square">
              {!it.available ? <span className="weekly-gone">已下架</span> : imgs[0] ? <img src={postImg(imgs[0])} alt="" loading="lazy" decoding="async" onError={hideBroken} /> : <span className="weekly-gone">文字帖</span>}
            </span>
            <span className="weekly-info">
              <b>{it.title}</b>
              <small>@{it.author_name}</small>
              <small className="muted weekly-meta"><span>{it.engaged} 人互动</span><span>♥ {it.likes}</span><span>评论 {it.comments}</span>{(it.image_count ?? 0) > 1 && <span>{it.image_count} 图</span>}</small>
            </span>
            {it.points > 0 && <span className="weekly-points">+{it.points}<small>积分</small></span>}
            {it.rank <= 3 && imgs.length > 1 && (
              <span className="weekly-strip">
                {imgs.map((m, i) => (
                  <span key={m} className="weekly-thumb">
                    <img src={postImg(m)} alt="" loading="lazy" decoding="async" onError={hideBroken} />
                    {i === imgs.length - 1 && more > 0 && <span className="weekly-more">+{more}</span>}
                  </span>
                ))}
              </span>
            )}
          </>
        );
        return <li key={it.content_id}>{it.available ? <Link className="weekly-item" to={`/community/p/${it.content_id}`}>{body}</Link> : <div className="weekly-item disabled">{body}</div>}</li>;
      })}
    </ol>
  );
}

export const WEEKLY_SEEN_KEY = "wkkw-weekly-seen";

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
export const when = (iso: string) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));

function rewardText(r: { size: number; rewards: Rewards }) {
  const parts = [`第 1 名 ${r.rewards.rank1}`];
  if (r.size >= 2) parts.push(`第 2–3 名 ${r.rewards.rank2_3}`);
  if (r.size >= 4) parts.push(`第 4–10 名 ${r.rewards.rank4_10}`);
  if (r.size >= 11) parts.push(`第 11–${r.size} 名 ${r.rewards.rank11_plus}`);
  return parts.join("、") + " 积分";
}

function Upcoming({ list }: { list: WeeklyIssue[] }) {
  if (list.length === 0) return null;
  return (
    <div className="weekly-upcoming">
      {list.map((u) => (
        <section key={u.id} className="card weekly-theme">
          <p className="eyebrow">第 {u.issue_no} 期 · {when(u.end_at)} 结算公布</p>
          <h2>{u.theme_title ? `主题：${u.theme_title}` : "不限主题"}</h2>
          {u.theme_desc && <p>{u.theme_desc}</p>}
          <p className="muted">
            统计 {when(u.start_at)} 起的观看人数
            {u.theme_only ? `，只统计报名本期主题的作品（已报名 ${u.entry_count ?? 0} 件）。投稿时在「参加每周必看」选这一期即可报名。` : "，所有二创都能上榜。"}
            {u.post_entry_only ? " 贴吧热帖榜只统计报名本期的帖子，发帖时选择这一期即可报名。" : ""}
          </p>
          {u.theme_title && <Link className="btn small primary" to="/submit">投稿参加</Link>}
        </section>
      ))}
    </div>
  );
}

export function WeeklyPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [search, setSearch] = useSearchParams();
  const { loading, me } = useSession();
  const [meta, setMeta] = useState<{ enabled: boolean; rules: Rules; upcoming: WeeklyIssue[]; issues: WeeklyIssue[] } | null>(null);
  const [detail, setDetail] = useState<{ issue: WeeklyIssue; items: Item[]; post_items?: PostItem[]; podcast_items?: PodcastItem[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (loading) return;
    api<NonNullable<typeof meta>>("GET", "/weekly")
      .then((r) => setMeta(r.data))
      .catch((e) => setErr(e instanceof ApiError && e.code === "AUTH_REQUIRED" ? "登录后查看每周必看" : errorText(e)));
  }, [loading, me]);

  useEffect(() => {
    if (!meta || meta.issues.length === 0) return;
    setDetail(null);
    api<NonNullable<typeof detail>>("GET", `/weekly/${id ?? "latest"}`)
      .then((r) => {
        setDetail(r.data);
        if (r.data.issue.id === meta.issues[0]!.id) try { localStorage.setItem(WEEKLY_SEEN_KEY, r.data.issue.id); } catch { /* 隐私模式 */ }
      })
      .catch((e) => setErr(e instanceof ApiError && e.code === "RESOURCE_NOT_FOUND" ? "这一期不存在" : errorText(e)));
  }, [meta, id]);

  if (err) return <div className="empty"><h2>{err}</h2>{!me ? <Link className="btn primary" to="/login" state={{ from: "/weekly" }}>登录</Link> : <Link className="btn" to="/weekly">看最新一期</Link>}</div>;
  if (!meta) return <p className="muted">正在加载…</p>;

  const r = meta.rules;
  const header = (
    <header className="weekly-hero">
      <p className="eyebrow">每期结算时间一到自动公布</p>
      <h1>wkkw 每周必看</h1>
      <p className="muted">
        按每一期统计时间内的观看人数排名粉丝二创，每位观众每天只计一次，作者本人观看不计。上榜作者可获得积分：{rewardText(r)}。
        {r.posts.enabled && <> 贴吧帖子另有「贴吧热帖榜」，按点赞或评论的会员人数排名：{rewardText(r.posts)}。</>}
        {r.podcasts?.enabled && <> 播客另有「播客热播榜」，不限主题，按收听人次排名：{rewardText(r.podcasts)}。</>}
      </p>
      <PollStrip place="weekly" />
    </header>
  );

  if (meta.issues.length === 0) {
    return (
      <div className="stack weekly">
        {header}
        <Upcoming list={meta.upcoming} />
        {meta.upcoming.length === 0 && (
          <div className="empty">
            <h2>{meta.enabled ? "首期即将发布" : "每周必看暂停中"}</h2>
            <div className="row" style={{ justifyContent: "center" }}><Link className="btn" to="/discover">看二创</Link><Link className="btn primary" to="/submit">投稿二创</Link></div>
          </div>
        )}
      </div>
    );
  }

  const issue = detail?.issue;
  const hasPosts = (detail?.post_items?.length ?? 0) > 0;
  const hasPods = (detail?.podcast_items?.length ?? 0) > 0;
  const want = search.get("tab");
  const tab: "videos" | "posts" | "podcasts" = hasPosts && want === "posts" ? "posts" : hasPods && want === "podcasts" ? "podcasts" : "videos";
  const setTab = (t: typeof tab) => setSearch(t === "videos" ? {} : { tab: t }, { replace: true });
  return (
    <div className="stack weekly">
      {header}
      <Upcoming list={meta.upcoming} />
      <div className="weekly-bar">
        <label className="weekly-select">
          <select aria-label="选择期数" value={issue?.id ?? id ?? meta.issues[0]!.id} onChange={(e) => nav(e.target.value === meta.issues[0]!.id ? "/weekly" : `/weekly/${e.target.value}`)}>
            {meta.issues.map((x) => <option key={x.id} value={x.id}>第 {x.issue_no} 期{x.theme_title ? ` · ${x.theme_title}` : ""}（{md(x.period_start)}–{md(x.period_end)}）</option>)}
          </select>
        </label>
      </div>
      {!detail ? <p className="muted">正在加载…</p> : (
        <>
          {(hasPosts || hasPods) && (
            <div className="weekly-tabs" role="tablist" aria-label="榜单">
              <button type="button" role="tab" aria-selected={tab === "videos"} className={tab === "videos" ? "active" : ""} onClick={() => setTab("videos")}>二创视频榜<small>{detail.items.length}</small></button>
              {hasPosts && <button type="button" role="tab" aria-selected={tab === "posts"} className={tab === "posts" ? "active" : ""} onClick={() => setTab("posts")}>贴吧热帖榜<small>{detail.post_items!.length}</small></button>}
              {hasPods && <button type="button" role="tab" aria-selected={tab === "podcasts"} className={tab === "podcasts" ? "active" : ""} onClick={() => setTab("podcasts")}>播客热播榜<small>{detail.podcast_items!.length}</small></button>}
            </div>
          )}
          <div>
            {detail.issue.theme_title && tab === "videos" && <h2 className="weekly-issue-theme">主题：{detail.issue.theme_title}</h2>}
            <p className="muted weekly-period">
              第 {detail.issue.issue_no} 期 · 统计 {md(detail.issue.period_start)}–{md(detail.issue.period_end)} ·{" "}
              {tab === "posts" ? `按点赞或评论的会员人数排名 · 共 ${detail.post_items!.length} 帖上榜` : tab === "podcasts" ? `按收听人次排名 · 共 ${detail.podcast_items!.length} 期上榜` : `共 ${detail.items.length} 件上榜`}
              {detail.issue.published_at ? ` · ${when(detail.issue.published_at)} 公布` : ""}
            </p>
          </div>
          {tab === "posts" ? <PostList items={detail.post_items!} /> : tab === "podcasts" ? <PodcastList items={detail.podcast_items!} /> : detail.items.length === 0 ? (
            <div className="empty"><p>这一期没有作品达到上榜门槛（至少 {r.min_views} 人观看{detail.issue.theme_only ? "，并报名本期主题" : ""}）。</p><Link className="btn primary" to="/submit">投稿二创</Link></div>
          ) : (
            <ol className="weekly-list">
              {detail.items.map((it) => {
                const body = (
                  <>
                    <span className={`weekly-rank${it.rank <= 3 ? ` top top${it.rank}` : ""}`} aria-label={`第 ${it.rank} 名`}>{it.rank}</span>
                    <span className="weekly-cover">
                      {it.available ? <img src={`/api/v1/contents/${it.content_id}/poster`} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} /> : <span className="weekly-gone">已下架</span>}
                    </span>
                    <span className="weekly-info">
                      <b>{it.title}</b>
                      <small>@{it.author_name}</small>
                      <small className="muted">{it.views} 人观看 · ♥ {it.likes}</small>
                    </span>
                    {it.points > 0 && <span className="weekly-points">+{it.points}<small>积分</small></span>}
                  </>
                );
                return <li key={it.content_id}>{it.available ? <Link className="weekly-item" to={`/posts/${it.content_id}`}>{body}</Link> : <div className="weekly-item disabled">{body}</div>}</li>;
              })}
            </ol>
          )}
        </>
      )}
      <p className="muted weekly-rules">
        规则：每期最多 {r.size} 件，至少 {r.min_views} 人观看才能上榜，同一位作者每期最多上榜 {r.max_per_author} 件；人数相同时比观看时长、点赞数。
        有主题的期只统计投稿时报名该主题的作品。结算时间一到自动公布并发放积分，发现刷量的作品不参加排名。
        {r.posts.enabled && <> 贴吧热帖榜：每期最多 {r.posts.size} 帖，统计期内至少 {r.posts.min_engaged} 位会员点赞或评论才能上榜（同一人只算一次，作者本人不计），同一位作者每期最多 {r.posts.max_per_author} 帖；人数相同时比评论数、点赞数。</>}
        {r.podcasts?.enabled && <> 播客热播榜：不限主题，每期最多 {r.podcasts.size} 期节目，统计期内至少 {r.podcasts.min_plays} 人次收听才能上榜（同一听众每天每期只算一次，作者本人不计），同一位作者每期最多 {r.podcasts.max_per_author} 期；人次相同时比总播放数。</>}
      </p>
    </div>
  );
}

/** 投稿编辑页：查看 / 更换 / 退出参加的主题（该期结算前） */
export function SubmissionWeeklyEntry({ contentId }: { contentId: string }) {
  const [cur, setCur] = useState<{ id: string; issue_no: number; theme_title: string; status: string } | null | undefined>(undefined);
  const [themes, setThemes] = useState<WeeklyTheme[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    void api<{ current: typeof cur }>("GET", `/submissions/${contentId}/weekly`).then((r) => setCur(r.data.current)).catch(() => setCur(null));
    void api<{ items: WeeklyTheme[] }>("GET", "/weekly/themes").then((r) => setThemes(r.data.items)).catch(() => setThemes([]));
  }, [contentId]);
  if (cur === undefined) return null;
  if (cur && cur.status !== "planned") return <p className="muted">已参加「每周必看」第 {cur.issue_no} 期 · {cur.theme_title}（已结算）</p>;
  if (!cur && themes.length === 0) return null;
  const list = cur && !themes.some((t) => t.id === cur.id) ? [{ id: cur.id, issue_no: cur.issue_no, theme_title: cur.theme_title, theme_desc: "", theme_only: true, start_at: "", end_at: new Date().toISOString() }, ...themes] : themes;
  return (
    <section className="card stack">
      <WeeklyThemeSelect id="fw-edit" themes={list} value={cur?.id ?? ""} onChange={async (v) => {
        setMsg(null);
        try {
          await api("PUT", `/submissions/${contentId}/weekly`, { weekly_issue_id: v || null });
          const t = list.find((x) => x.id === v);
          setCur(t ? { id: t.id, issue_no: t.issue_no, theme_title: t.theme_title, status: "planned" } : null);
          setMsg(v ? "已报名" : "已退出主题");
        } catch (e) { setMsg(errorText(e)); }
      }} />
      {msg && <small role="status">{msg}</small>}
    </section>
  );
}

/** 投稿表单用：选择参加哪一期主题 */
export interface WeeklyTheme { id: string; issue_no: number; theme_title: string; theme_desc: string; theme_only: boolean; start_at: string; end_at: string }
export function WeeklyThemeSelect({ value, onChange, themes, id, post }: { value: string; onChange: (v: string) => void; themes: WeeklyTheme[]; id: string; post?: boolean }) {
  const sel = themes.find((t) => t.id === value);
  return (
    <div className="field">
      <label htmlFor={id}>{post ? "参加每周必看 · 贴吧热帖榜" : "参加每周必看"}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{post ? "不报名" : "不参加主题"}</option>
        {themes.map((t) => <option key={t.id} value={t.id}>第 {t.issue_no} 期 · {t.theme_title || "不限主题"}（{when(t.end_at)} 截止）</option>)}
      </select>
      {post ? (
        sel
          ? <small className="muted">{sel.theme_desc ? `${sel.theme_desc} ` : ""}报名后，这篇帖子在本期统计时间内收到的点赞、评论会参加贴吧热帖榜排名。帖子需在截止前公开。</small>
          : <small className="muted">{themes.some((t) => t.theme_only) ? "有的期只统计报名的帖子，想上榜记得报名。" : "报名后可参加贴吧热帖榜，赢积分。"}<Link to="/weekly?tab=posts">看看榜单</Link></small>
      ) : sel ? <small className="muted">{sel.theme_desc || "报名后，这件作品会参加本期主题排名。"}作品需在截止前审核通过上架。</small> : <small className="muted"><Link to="/weekly">看看本期主题</Link></small>}
    </div>
  );
}

/** 帖子详情页（作者本人）：查看 / 报名 / 更换 / 退出贴吧热帖榜（该期结算前） */
export function PostWeeklyEntry({ postId }: { postId: string }) {
  const [cur, setCur] = useState<{ id: string; issue_no: number; theme_title: string; status: string } | null | undefined>(undefined);
  const [issues, setIssues] = useState<WeeklyTheme[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    void api<{ current: typeof cur }>("GET", `/community/posts/${postId}/weekly`).then((r) => setCur(r.data.current)).catch(() => setCur(null));
    void api<{ items: WeeklyTheme[] }>("GET", "/weekly/post-issues").then((r) => setIssues(r.data.items)).catch(() => setIssues([]));
  }, [postId]);
  if (cur === undefined) return null;
  if (cur && cur.status !== "planned") return <p className="muted">已参加「每周必看」第 {cur.issue_no} 期贴吧热帖榜（已结算）</p>;
  if (!cur && issues.length === 0) return null;
  const list = cur && !issues.some((t) => t.id === cur.id) ? [{ id: cur.id, issue_no: cur.issue_no, theme_title: cur.theme_title, theme_desc: "", theme_only: false, start_at: "", end_at: new Date().toISOString() }, ...issues] : issues;
  return (
    <div className="stack post-weekly">
      <WeeklyThemeSelect post id={`pw-${postId}`} themes={list} value={cur?.id ?? ""} onChange={async (v) => {
        setMsg(null);
        try {
          await api("PUT", `/community/posts/${postId}/weekly`, { weekly_issue_id: v || null });
          const t = list.find((x) => x.id === v);
          setCur(t ? { id: t.id, issue_no: t.issue_no, theme_title: t.theme_title, status: "planned" } : null);
          setMsg(v ? "已报名" : "已退出本期");
        } catch (e) { setMsg(errorText(e)); }
      }} />
      {msg && <small role="status">{msg}</small>}
    </div>
  );
}
