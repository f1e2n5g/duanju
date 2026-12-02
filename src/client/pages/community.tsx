import { ShareToChatButton } from "../chat/entry";
import { UiIcon } from "../components/UiIcon";
import { PollStrip, PollWidget, PostPollBuilder, newPostPoll, postPollPayload, type PostPollDraft } from "./polls";
import { PostSearch } from "../components/PostSearch";
import { useCallback, useEffect, useRef, useState } from "react";
import { MentionText, useMentionPicker } from "../components/Mention";
import { Avatar } from "../components/Avatar";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api, ApiError, errorText, fieldErrors } from "../api";
import { useSession } from "../session";
import { CommentsSheet } from "../components/Comments";
import { EmailVerifyDialog, isEmailVerificationError, needsEmailVerification, type GatedAction } from "../components/EmailVerifyDialog";
import type { FeedItem } from "../components/Feed";
import { AUDIO_FORMATS_TEXT, MediaPicker, PostAudio, PostImages, fmtDuration, type MediaItem } from "../components/PostMedia";
import { ContentReportButton, LoginSheet, ReportSheet } from "../components/ReportSheet";
import { PostWeeklyEntry, WeeklyThemeSelect, type WeeklyTheme } from "./weekly";

/**
 * 粉丝贴吧（站主 2026-11-20：社区改为贴吧）
 * - 贴吧：会员发帖，可附图片（最多 9 张）、音频（1 段）；默认按最后回复排序
 * - 二创区：粉丝视频二创（视频统一放这里）
 * - 官方动态
 * 2026-11-21 优化：手机首屏、发帖入口（电脑输入框 / 手机浮动按钮）、统一选中样式、帖子卡片头像与大图、举报改点选、未登录不再一闪跳走
 */

export interface Post {
  id: string;
  kind: "official" | "discussion";
  title: string;
  body_text: string;
  author: { level?: number; display_name: string; is_official: boolean; identity_id?: string | null; avatar_url?: string | null };
  series: { id: string; title: string | null; slug: string | null } | null;
  like_count: number;
  liked: boolean;
  comment_count: number;
  images: MediaItem[];
  image_count: number;
  audio: MediaItem[];
  last_reply_at: string | null;
  is_pinned: boolean;
  is_mine: boolean;
  state: "published" | "pending" | "rejected" | "hidden" | "withdrawn";
  published_at: string | null;
  created_at: string;
  has_poll?: boolean;
  poll_id?: string | null;
}
type Tab = "official" | "fan" | "discussion" | "wall";
type Sort = "reply" | "new" | "hot";
type Filter = "all" | "image" | "audio";

const STATE_LABEL: Record<Post["state"], string> = { published: "已公开", pending: "审核中，仅自己可见", rejected: "未通过审核", hidden: "已被隐藏", withdrawn: "已撤回" };
const ago = (s: string | null) => {
  if (!s) return "";
  const d = (Date.now() - new Date(s).getTime()) / 1000;
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  return new Date(s).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" });
};

/** 站内统一图标（不用 emoji：部分 Windows 字体会显示成方框） */
const ICON_PATHS = {
  image: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm1 12h14l-4.5-6-3.5 4.5-2.5-3L5 17zm3.5-7a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z",
  audio: "M9 17.5a2.5 2.5 0 1 1-2.5-2.5c.18 0 .34.02.5.05V5l12-2v11.5a2.5 2.5 0 1 1-2.5-2.5c.18 0 .34.02.5.05V6.4L9 7.7v9.8z",
  all: "M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7z",
  heart: "M12 20.5s-7.5-4.6-9.2-9.3C1.7 8 3.6 4.5 7.1 4.5c2 0 3.6 1.1 4.9 2.9 1.3-1.8 2.9-2.9 4.9-2.9 3.5 0 5.4 3.5 4.3 6.7-1.7 4.7-9.2 9.3-9.2 9.3z",
  comment: "M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-8l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z",
  pen: "M4 20h4L19 9l-4-4L4 16v4zm11.5-16.5 4 4 1.2-1.2a1.4 1.4 0 0 0 0-2l-2-2a1.4 1.4 0 0 0-2 0l-1.2 1.2z",
} as const;
export function Icon({ name, size = 16 }: { name: keyof typeof ICON_PATHS; size?: number }) {
  return <svg className="ico" viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true"><path d={ICON_PATHS[name]} /></svg>;
}

export { Avatar };

/** 列表里直接点赞：不进帖子；乐观更新，失败还原；没登录跳登录页 */
function ListLike({ p, className, size = 16 }: { p: Post; className: string; size?: number }) {
  const { me } = useSession();
  const nav = useNavigate();
  const [st, setSt] = useState({ liked: p.liked, n: p.like_count });
  const [busy, setBusy] = useState(false);
  useEffect(() => setSt({ liked: p.liked, n: p.like_count }), [p.liked, p.like_count]);
  const click = async (e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    if (!me) return nav("/login", { state: { from: "/community" } });
    if (busy || p.state !== "published") return;
    const prev = st;
    setSt({ liked: !st.liked, n: Math.max(0, st.n + (st.liked ? -1 : 1)) });
    setBusy(true);
    try {
      const r = await api<{ liked: boolean; like_count: number }>(prev.liked ? "DELETE" : "PUT", `/contents/${p.id}/like`);
      setSt({ liked: r.data.liked, n: r.data.like_count });
    } catch { setSt(prev); } finally { setBusy(false); }
  };
  return (
    <button type="button" className={`${className} list-like ${st.liked ? "on" : ""}`} aria-pressed={st.liked} aria-label={st.liked ? "取消点赞" : "点赞"} onClick={click}>
      <Icon name="heart" size={size} />{st.n || (size >= 16 ? "赞" : "")}
    </button>
  );
}

function PostCard({ p, sort }: { p: Post; sort?: Sort }) {
  const replied = sort === "reply" && p.last_reply_at;
  const n = p.images.length;
  return (
    <Link to={`/community/p/${p.id}`} className={`post-card ${p.kind === "official" ? "official" : ""}`}>
      <span className="post-head">
        <Avatar name={p.author.display_name} src={p.author.avatar_url} official={p.author.is_official && !p.author.identity_id} />
        <span className="post-who">
          <span className="post-name">
            <b className="ellipsis">{p.author.display_name}</b> {p.author.level && <small className="tag member-badge" data-level={p.author.level}><img width="24" height="24" alt="" src={`/icons/rank-${p.author.level}.webp`}/> Lv.{p.author.level}</small>}
            {p.author.is_official && <span className="tag accent">官方</span>}
            {p.is_pinned && <span className="tag pin">置顶</span>}
            {p.state !== "published" && <span className="tag warn">{STATE_LABEL[p.state]}</span>}
          </span>
          <small className="muted">{replied ? `${ago(p.last_reply_at)}回复` : ago(p.published_at ?? p.created_at)}</small>
        </span>
      </span>
      <span className="post-title">{p.title}</span>
      {p.body_text && <span className="post-excerpt">{p.body_text}</span>}
      {n > 0 && (
        <span className={`post-card-thumbs n${Math.min(n, 3)}`}>
          {p.images.map((m, i) => (
            <span key={m.id} className="post-card-thumb">
              <img src={m.url} alt="" loading="lazy" decoding="async" />
              {i === n - 1 && p.image_count > n && <span className="more">+{p.image_count - n}</span>}
            </span>
          ))}
        </span>
      )}
      {p.audio.length > 0 && <span className="post-audio-chip"><Icon name="audio" size={14} />音频{p.audio[0]!.duration_ms ? ` · ${fmtDuration(p.audio[0]!.duration_ms)}` : ""}</span>}
      <span className="post-foot">
        {p.series && <span className="post-topic">#{p.series.title}</span>}
        <span className="spacer" />
        <ListLike p={p} className="post-stat" />
        <span className="post-stat"><Icon name="comment" />{p.comment_count || "评论"}</span>
      </span>
    </Link>
  );
}

function PostList({ tab, sort = "new", filter = "all", search }: { search:string; tab: "official" | "discussion"; sort?: Sort; filter?: Filter }) {
  const { loading, me } = useSession();
  const [items, setItems] = useState<Post[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async (more?: string | null) => {
    try {
      const q = tab === "discussion" ? `&sort=${sort}${filter !== "all" ? `&filter=${filter}` : ""}` : "";
      const r = await api<{ items: Post[] }>("GET", `/community/posts?tab=${tab}${q}&q=${encodeURIComponent(search)}${more ? `&cursor=${encodeURIComponent(more)}` : ""}`);
      setItems((prev) => (more && prev ? [...prev, ...r.data.items] : r.data.items));
      setCursor((r.meta as { next_cursor?: string | null }).next_cursor ?? null);
    } catch (e) {
      setErr(e instanceof ApiError && e.code === "AUTH_REQUIRED" ? "登录后查看社区内容" : errorText(e));
      setItems([]);
    }
  }, [tab, sort, filter, search]);
  useEffect(() => { if (!loading) { setItems(null); setErr(null); void load(); } }, [load, loading, me]);
  if (err) return <div className="empty"><p>{err}</p>{!me && <Link className="btn primary" to="/login" state={{ from: "/community" }}>登录</Link>}</div>;
  if (!items) return <div className="stack" aria-busy="true">{[0, 1, 2].map((i) => <div key={i} className="post-card skeleton" />)}</div>;
  if (items.length === 0) return <div className="empty">{search ? "没有找到匹配的帖子" : tab === "official" ? "还没有官方动态" : filter === "image" ? "还没有图片帖" : filter === "audio" ? "还没有音频帖" : "贴吧还没有帖子，来发第一篇吧！"}</div>;
  return (
    <div className="stack post-list">
      {items.map((p) => <div key={p.id} className="reportable-card"><PostCard p={p} sort={tab === "discussion" ? sort : undefined} />{p.state === "published" && !p.is_mine && <ContentReportButton id={p.id} className="btn small card-report" />}</div>)}
      {cursor && <button className="btn ghost" onClick={() => void load(cursor)}>加载更多</button>}
    </div>
  );
}

/** 照片墙：有图片的贴吧帖子，小红书式双列瀑布流（封面 = 第一张图，按原图比例） */
function PhotoWall({ search }: { search: string }) {
  const { loading, me } = useSession();
  const [sort, setSort] = useState<"hot" | "new">("hot");
  const [items, setItems] = useState<Post[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async (more?: string | null) => {
    setBusy(true);
    try {
      const r = await api<{ items: Post[] }>("GET", `/community/posts?tab=discussion&sort=${sort}&filter=image&q=${encodeURIComponent(search)}${more ? `&cursor=${encodeURIComponent(more)}` : ""}`);
      setItems((prev) => (more && prev ? [...prev, ...r.data.items] : r.data.items));
      setCursor((r.meta as { next_cursor?: string | null }).next_cursor ?? null);
    } catch (e) {
      setErr(e instanceof ApiError && e.code === "AUTH_REQUIRED" ? "登录后查看照片墙" : errorText(e));
      setItems([]);
    } finally { setBusy(false); }
  }, [sort, search]);
  useEffect(() => { if (!loading) { setItems(null); setErr(null); void load(); } }, [load, loading, me]);
  // 滚到底自动加载下一页
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !cursor) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting) && !busy) void load(cursor); }, { rootMargin: "400px" });
    io.observe(el);
    return () => io.disconnect();
  }, [cursor, busy, load]);
  if (err) return <div className="empty"><p>{err}</p>{!me && <Link className="btn primary" to="/login" state={{ from: "/community?tab=wall" }}>登录</Link>}</div>;
  return (
    <div className="stack">
      <div className="tieba-filters">
        <span className="chips" role="group" aria-label="排序">
          <button className="chip" aria-pressed={sort === "hot"} onClick={() => setSort("hot")}>热门</button>
          <button className="chip" aria-pressed={sort === "new"} onClick={() => setSort("new")}>最新</button>
        </span>
      </div>
      {!items ? (
        <div className="photo-wall" aria-busy="true">{[180, 240, 200, 260].map((h, i) => <div key={i} className="wall-card skeleton" style={{ height: h }} />)}</div>
      ) : items.length === 0 ? (
        <div className="empty">{search ? "没有找到匹配的图片帖" : "还没有图片帖，到「贴吧」发一篇带图的帖子吧！"}</div>
      ) : (
        <div className="photo-wall">
          {items.map((p) => {
            const img = p.images[0];
            const ratio = img?.width && img?.height ? Math.min(Math.max(img.height / img.width, 0.6), 1.6) : 1.25;
            return (
              <Link key={p.id} to={`/community/p/${p.id}`} className="wall-card">
                <span className="wall-img" style={{ aspectRatio: `1 / ${ratio}` }}>
                  {img && <img src={img.url} alt="" loading="lazy" decoding="async" />}
                  {p.image_count > 1 && <span className="wall-count"><Icon name="image" size={12} />{p.image_count}</span>}
                </span>
                <span className="wall-title">{p.title}</span>
                <span className="wall-foot">
                  <Avatar name={p.author.display_name} src={p.author.avatar_url} official={p.author.is_official && !p.author.identity_id} size={20} />
                  <span className="ellipsis">{p.author.display_name}</span>
                  <ListLike p={p} className="wall-like" size={14} />
                </span>
              </Link>
            );
          })}
        </div>
      )}
      <div ref={sentinel} />
      {cursor && <button className="btn ghost" disabled={busy} onClick={() => void load(cursor)}>{busy ? "正在加载…" : "加载更多"}</button>}
    </div>
  );
}

function FanWorks() {
  const { loading, me, site } = useSession();
  const [sort, setSort] = useState<"latest" | "hot">("latest");
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (loading) return;
    setItems(null);
    api<{ items: FeedItem[] }>("GET", `/discover?sort=${sort}`)
      .then((r) => setItems(r.data.items))
      .catch((e) => { setErr(e instanceof ApiError && e.code === "AUTH_REQUIRED" ? "登录后查看粉丝二创" : errorText(e)); setItems([]); });
  }, [loading, me, sort]);
  if (err) return <div className="empty"><p>{err}</p>{!me && <Link className="btn primary" to="/login" state={{ from: "/community?tab=fan" }}>登录</Link>}</div>;
  return (
    <div className="stack">
      <div className="tieba-filters">
        <span className="chips" role="group" aria-label="排序">
          <button className="chip" aria-pressed={sort === "latest"} onClick={() => setSort("latest")}>最新</button>
          <button className="chip" aria-pressed={sort === "hot"} onClick={() => setSort("hot")}>热门</button>
        </span>
        <span className="row" style={{ gap: 8 }}>
          {site?.weekly?.enabled && <Link className="btn small" to="/weekly">🏆 每周必看</Link>}
          <Link className="btn small" to="/discover">全屏刷二创</Link>
          <Link className="btn small primary" to="/submit">投稿二创</Link>
        </span>
      </div>
      <small className="muted">视频作品都放在二创区：剪辑、混剪、翻拍、配音视频请点「投稿二创」，审核通过后公开。</small>
      {!items ? <p className="muted">正在加载…</p> : items.length === 0 ? <div className="empty">还没有粉丝二创，来投第一支吧！</div> : (
        <div className="cover-grid">
          {items.map((it) => {
            const x = it as FeedItem & { title?: string; author?: string; like_count?: number; views?: number };
            return (
              <div key={it.content_id} className="reportable-card"><Link to={`/posts/${it.content_id}`} className="cover-card" aria-label={`${x.author ?? ""} 的二创：${x.title ?? ""}`}>
                <img src={`/api/v1/contents/${it.content_id}/poster`} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} />
                <span className="cover-badge">▶ {x.views ?? 0}</span>
                <span className="cover-meta"><b>{x.title}</b><small>{x.author}{it.co_author ? ` × ${it.co_author}` : ""} · ♥ {x.like_count ?? 0}</small></span>
              </Link><ContentReportButton id={it.content_id} fan className="btn small card-report" /></div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Composer({ onDone, onNeedLogin }: { onDone: (msg: string) => void; onNeedLogin: (msg: string) => void }) {
  const { me, site } = useSession();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [media, setMedia] = useState<MediaItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [gate, setGate] = useState<GatedAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [weeklyIssues, setWeeklyIssues] = useState<WeeklyTheme[]>([]);
  const [weeklyId, setWeeklyId] = useState("");
  const [poll, setPoll] = useState<PostPollDraft | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const mention = useMentionPicker(text, setText, bodyRef);
  if (site?.features.posts === "disabled") return <p className="muted">贴吧暂未开放发帖。</p>;
  const start = () => {
    if (!me) return onNeedLogin("登录后可以发帖");
    if (needsEmailVerification(site, me, "post")) return setGate("post");
    void api<{ items: WeeklyTheme[] }>("GET", "/weekly/post-issues").then((r) => setWeeklyIssues(r.data.items)).catch(() => setWeeklyIssues([]));
    setOpen(true);
    requestAnimationFrame(() => document.getElementById("post-title")?.focus());
  };
  async function submit() {
    setErrs({}); setMsg(null); setBusy(true);
    try {
      const r = await api<{ message: string }>("POST", "/community/posts", { title, body_text: text, series_id: null, media_ids: media.map((m) => m.id), weekly_issue_id: weeklyId || null, poll: postPollPayload(poll) });
      setTitle(""); setText(""); setMedia([]); setWeeklyId(""); setPoll(null); setResetKey((k) => k + 1); setOpen(false);
      onDone(r.data.message);
    } catch (e) {
      if (isEmailVerificationError(e)) setGate("post");
      else { setErrs(fieldErrors(e)); setMsg(errorText(e)); }
    } finally { setBusy(false); }
  }
  const pollOk = !poll || (poll.options.filter((o) => o.label.trim()).length >= 2 && !poll.uploading);
  const canSend = !busy && !uploading && pollOk && title.trim().length >= 2 && (text.trim().length > 0 || media.length > 0);
  const name = me?.identity?.display_name ?? me?.login_name ?? "";
  return (
    <>
      {!open ? (
        <>
          <button type="button" className="compose-bar" onClick={start}>
            {me ? <Avatar name={name} src={me?.identity?.avatar_url} size={34} /> : <span className="compose-bar-ico"><Icon name="pen" /></span>}
            <span className="compose-bar-text">{me ? "说点什么…分享想法、截图或配音" : "登录后发帖，和大家聊聊剧情"}</span>
            <span className="compose-bar-btn">发帖</span>
          </button>
          <button type="button" className="compose-fab" onClick={start} aria-label="发帖"><Icon name="pen" size={22} /></button>
        </>
      ) : (
        <div className="card stack composer">
          <div className="post-head"><Avatar name={name} src={me?.identity?.avatar_url} size={34} /><b>{name}</b></div>
          <div className="field"><label htmlFor="post-title">标题</label><input id="post-title" maxLength={60} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="一句话说明你想聊什么" />{errs.title && <small className="error">{errs.title}</small>}</div>
          <div className="field"><label htmlFor="post-body">内容</label><div className="mention-wrap">{mention.popup}<textarea ref={bodyRef} id="post-body" rows={5} maxLength={2000} value={text} onChange={(e) => { setText(e.target.value); mention.detect(); }} onClick={mention.detect} onKeyUp={(e) => !["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(e.key) && mention.detect()} onKeyDown={(e) => { mention.onKeyDown(e); }} placeholder="最多 2000 字；只发图片或音频也可以。输入 @ 可以提到别人。请遵守吧规，不要发广告或剧透标题。" /></div><button type="button" className="btn small ghost" style={{ alignSelf: "flex-start" }} onClick={mention.start}>@ 提到某人</button>{(errs.body_text || errs.media_ids) && <small className="error">{errs.body_text ?? errs.media_ids}</small>}</div>
          <MediaPicker resetKey={resetKey} onChange={(items, b) => { setMedia(items); setUploading(b); }} />
          {weeklyIssues.length > 0 && <WeeklyThemeSelect post id="post-weekly" themes={weeklyIssues} value={weeklyId} onChange={setWeeklyId} />}
          {errs.weekly_issue_id && <small className="error">{errs.weekly_issue_id}</small>}
          {site?.features.post_polls === "available" && (poll
            ? <PostPollBuilder draft={poll} onChange={setPoll} />
            : <button type="button" className="btn small ghost btn-ico" style={{ alignSelf: "flex-start" }} onClick={() => setPoll(newPostPoll())}><UiIcon name="vote" size={16} />附加投票</button>)}
          {Object.keys(errs).some((k) => k.startsWith("poll")) && <small className="error">{Object.entries(errs).find(([k]) => k.startsWith("poll"))![1]}</small>}
          <small className="muted">
            图片最多 9 张（JPG、PNG、GIF、WebP，iPhone 照片会自动转换），音频 1 段（{AUDIO_FORMATS_TEXT}）。视频请到 <Link to="/community?tab=fan">二创区</Link> 投稿。
            {site?.features.post_review_mode === "pre_moderation" ? " 帖子需要审核，通过后公开显示。" : " 帖子发布后立即公开，违规内容会被隐藏。"}{text.length > 0 && ` · ${[...text].length}/2000`}
          </small>
          {msg && <div className="alert error" role="status">{msg}</div>}
          <div className="row">
            <button className="btn primary" disabled={!canSend} onClick={submit}>{uploading ? "等待附件上传…" : busy ? "正在送出…" : "送出"}</button>
            <button className="btn ghost" onClick={() => setOpen(false)}>取消</button>
          </div>
        </div>
      )}
      <EmailVerifyDialog action={gate} onClose={() => setGate(null)} />
    </>
  );
}

function MyPosts({ refreshKey }: { refreshKey: number }) {
  const { me } = useSession();
  const [items, setItems] = useState<Post[] | null>(null);
  useEffect(() => { if (me) api<Post[]>("GET", "/me/posts").then((r) => setItems(r.data)).catch(() => setItems([])); }, [me, refreshKey]);
  const mine = (items ?? []).filter((p) => p.state !== "published");
  if (!me || mine.length === 0) return null;
  return (
    <details className="card">
      <summary>我的待审 / 未通过帖子（{mine.length}）</summary>
      <div className="stack" style={{ marginTop: 8 }}>{mine.map((p) => <PostCard key={p.id} p={p} />)}</div>
    </details>
  );
}

export function CommunityPage() {
  const [search,setSearch]=useState("");
  const [params, setParams] = useSearchParams();
  const tab = (["official", "fan", "discussion", "wall"].includes(params.get("tab") ?? "") ? params.get("tab") : "discussion") as Tab;
  const sort: Sort = params.get("sort") === "new" ? "new" : params.get("sort") === "reply" ? "reply" : "hot";
  const filter: Filter = params.get("filter") === "image" ? "image" : params.get("filter") === "audio" ? "audio" : "all";
  const [msg, setMsg] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loginAsk, setLoginAsk] = useState<string | null>(null);
  const setQuery = (next: { tab?: Tab; sort?: Sort; filter?: Filter }) => {
    const t = next.tab ?? tab;
    const q: Record<string, string> = {};
    if (t !== "discussion") q.tab = t;
    else {
      const so = next.sort ?? sort;
      const fi = next.filter ?? filter;
      if (so !== "hot") q.sort = so;
      if (fi !== "all") q.filter = fi;
    }
    setParams(q, { replace: true });
  };
  const go = (t: Tab) => { setMsg(null); setQuery({ tab: t, sort: "hot", filter: "all" }); };
  return (
    <div className="stack community">
      <PollStrip place="community" />
      <div className="community-tabs" role="group" aria-label="贴吧内容">
        <button aria-pressed={tab === "discussion"} onClick={() => go("discussion")}>贴吧</button>
        <button aria-pressed={tab === "wall"} onClick={() => go("wall")}>照片墙</button>
        <button aria-pressed={tab === "fan"} onClick={() => go("fan")}>二创区</button>
        <button aria-pressed={tab === "official"} onClick={() => go("official")}>官方动态</button>
      </div>
      {msg && <div className="alert ok" role="status" onClick={() => setMsg(null)}>{msg}</div>}
      {tab !== "fan" && <PostSearch scope="贴吧" onSearch={setSearch}/> }
      {tab === "official" && <PostList key={search} search={search} tab="official" />}
      {tab === "fan" && <FanWorks />}
      {tab === "wall" && <PhotoWall key={search} search={search} />}
      {tab === "discussion" && (
        <>
          <Composer onDone={(m) => { setMsg(m); setRefresh((n) => n + 1); }} onNeedLogin={setLoginAsk} />
          <MyPosts refreshKey={refresh} />
          <div className="tieba-filters">
            <span className="chips" role="group" aria-label="排序">
              <button className="chip" aria-pressed={sort === "hot"} onClick={() => setQuery({ sort: "hot" })}>热门</button>
              <button className="chip" aria-pressed={sort === "reply"} onClick={() => setQuery({ sort: "reply" })}>最新回复</button>
              <button className="chip" aria-pressed={sort === "new"} onClick={() => setQuery({ sort: "new" })}>最新发布</button>
            </span>
            <span className="chips" role="group" aria-label="筛选">
              {(["all", "image", "audio"] as const).map((f) => (
                <button key={f} className="chip" aria-pressed={filter === f} onClick={() => setQuery({ filter: f })}><Icon name={f} size={14} />{{ all: "全部", image: "图片", audio: "音频" }[f]}</button>
              ))}
            </span>
          </div>
          <PostList search={search} key={JSON.stringify([refresh,search])} tab="discussion" sort={sort} filter={filter} />
        </>
      )}
      <LoginSheet text={loginAsk} next="/community" onClose={() => setLoginAsk(null)} />
    </div>
  );
}

export function PostDetailPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const { loading, me } = useSession();
  const [p, setP] = useState<Post | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [loginAsk, setLoginAsk] = useState<string | null>(null);
  const [reporting, setReporting] = useState(false);
  const load = useCallback(async () => {
    try { setP((await api<Post>("GET", `/community/posts/${id}`)).data); } catch (e) { setErr(e instanceof ApiError && e.code === "AUTH_REQUIRED" ? "登录后查看" : "帖子不存在或已被隐藏"); }
  }, [id]);
  useEffect(() => { if (!loading) void load(); }, [load, loading, me]);
  if (err) return <div className="empty"><h2>{err}</h2><Link className="btn" to="/community">返回贴吧</Link></div>;
  if (!p) return <p className="muted">正在加载…</p>;
  const needLogin = (m: string) => setLoginAsk(m);
  async function like() {
    if (!me) return needLogin("登录后可以点赞");
    try {
      const r = await api<{ liked: boolean; like_count: number }>(p!.liked ? "DELETE" : "PUT", `/contents/${p!.id}/like`);
      setP({ ...p!, liked: r.data.liked, like_count: r.data.like_count });
    } catch (e) { setMsg(errorText(e)); }
  }
  function report() {
    if (!me) return needLogin("登录后可以举报");
    setReporting(true);
  }
  async function withdraw() {
    if (!confirm("确定撤回这篇帖子？撤回后其他人将看不到。")) return;
    try { await api("DELETE", `/community/posts/${p!.id}`); nav("/community"); } catch (e) { setMsg(errorText(e)); }
  }
  return (
    <div className="stack community">
      <Link to={p.kind === "official" ? "/community?tab=official" : "/community"} className="muted back-link">‹ 返回{p.kind === "official" ? "官方动态" : "贴吧"}</Link>
      <article className={`card stack post-detail ${p.kind === "official" ? "official" : ""}`}>
        <div className="post-head">
          <Avatar name={p.author.display_name} src={p.author.avatar_url} official={p.author.is_official && !p.author.identity_id} size={42} />
          <span className="post-who">
            <span className="post-name">
              {p.author.identity_id ? <Link to={`/u/${p.author.identity_id}`}><b>{p.author.display_name}</b> {p.author.level && <small className="tag member-badge" data-level={p.author.level}><img width="24" height="24" alt="" src={`/icons/rank-${p.author.level}.webp`}/> Lv.{p.author.level}</small>}</Link> : <b>{p.author.display_name}</b>}
              {p.author.is_official && <span className="tag accent">官方</span>}
              {p.is_pinned && <span className="tag pin">置顶</span>}
              {p.state !== "published" && <span className="tag warn">{STATE_LABEL[p.state]}</span>}
            </span>
            <small className="muted">{ago(p.published_at ?? p.created_at)}</small>
          </span>
        </div>
        <h1 className="post-detail-title">{p.title}</h1>
        {p.body_text && <div className="post-body"><MentionText text={p.body_text} /></div>}
        <PostImages images={p.images} />
        <PostAudio audio={p.audio} />
        {p.poll_id && <PollWidget pollId={p.poll_id} compactHeader />}
        {p.series?.slug && <Link className="post-topic" to={`/series/${p.series.slug}`}>#{p.series.title}</Link>}
        {msg && <div className="alert ok" role="status" onClick={() => setMsg(null)}>{msg}</div>}
        {p.is_mine && p.kind === "discussion" && p.state !== "withdrawn" && <PostWeeklyEntry postId={p.id} />}
        <div className="post-actions">
          {p.state === "published" && <button className={`btn small like-btn ${p.liked ? "on" : ""}`} aria-pressed={p.liked} onClick={like}><Icon name="heart" />{p.like_count || "点赞"}</button>}
          {p.state === "published" && <ShareToChatButton share={{ type: "post", id: p.id, title: p.title }} className="btn small" label="💬 分享" />}
          <span className="spacer" />
          {p.state === "published" && !p.is_mine && <button className="btn small ghost subtle" onClick={report}>举报</button>}
          {p.is_mine && p.kind === "discussion" && <button className="btn small ghost subtle" onClick={withdraw}>撤回</button>}
        </div>
      </article>
      {p.state === "published" && <CommentsSheet inline contentId={p.id} title={p.title} onClose={() => undefined} onNeedLogin={needLogin} />}
      <LoginSheet text={loginAsk} next={`/community/p/${p.id}`} onClose={() => setLoginAsk(null)} />
      <ReportSheet target={reporting ? { type: "content", id: p.id } : null} onClose={() => setReporting(false)} onDone={setMsg} />
    </div>
  );
}
