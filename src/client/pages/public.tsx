import { PollTabLink } from "./polls";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, ApiError } from "../api";
import { useSession } from "../session";
import { Feed, type FeedItem } from "../components/Feed";
import { Sticker } from "../components/Art";
import { TipBanner } from "../components/Tip";
import { useWeeklyNew } from "../layout/PublicLayout";

import type { Post } from "./community";

function ranked(items: FeedItem[]) {
  const now = Date.now();
  const score = (x: FeedItem) => {
    const age = Math.max(0, now - new Date(x.published_at ?? now).getTime()) / 86400000;
    return (1 + Math.log1p((x.views ?? 0) + 4*x.like_count + 6*x.comment_count + 8*(x.shares ?? 0))) / Math.sqrt(1 + age/3);
  };
  const queues = [items.filter(x => x.kind !== "discussion" && x.kind !== "fan_work"), items.filter(x => x.kind === "fan_work"), items.filter(x => x.kind === "discussion")];
  queues.forEach(q => q.sort((a,b) => score(b)-score(a)));
  const result: FeedItem[] = [];
  while (queues.some(q => q.length)) {
    const round = queues.filter(q => q.length).map(q => q.shift()!);
    round.sort((a, b) => score(b) - score(a));
    result.push(...round);
  }
  return result;
}

function discussion(p: Post): FeedItem {
  return { kind:"discussion", content_id:p.id, author:p.author.display_name, title:p.title, synopsis:p.body_text, discussionImage:p.images[0]?.url,
    published_at:p.published_at, comment_count:p.comment_count, like_count:p.like_count, liked:p.liked,
    episode_id:null, episode_no:0, access_mode:"", duration_ms:0, width:0, height:0, series_id:"", series_slug:"", series_title:"", update_status:"", planned_episode_count:null, series_published_count:0, following:false, follower_count:0 };
}

/** 首页：红果式全屏竖滑刷剧 */
/** 首页「答题赏」按钮暂停跳转（站主 2026-11-30），点了只提示下一场时间；到点后按钮自动隐藏，等下一届设定 */
const QUIZ_NEXT_AT = Date.parse("2026-12-04T12:00:00+08:00");

export function HomePage() {
  const { site, me, loading } = useSession();
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [needLogin, setNeedLogin] = useState(false);
  const [tab, setTab] = useState<"recommend" | "featured">("recommend");
  const [reload, setReload] = useState(0);
  const [quizTip, setQuizTip] = useState(false);
  useEffect(() => { if (!quizTip) return; const t = window.setTimeout(() => setQuizTip(false), 3500); return () => window.clearTimeout(t); }, [quizTip]);
  const weeklyNew = useWeeklyNew();
  useEffect(() => {
    if (loading) return;
    setItems(null);
    let current = true;
    const load = tab === "featured"
      ? api<{items: FeedItem[]}>("GET", "/discover?featured=1").then(r => r.data.items)
      : Promise.all([
          api<{items: FeedItem[]}>("GET", "/feed").then(r => r.data.items),
          api<{items: FeedItem[]}>("GET", "/discover?sort=hot").then(r => r.data.items).catch(() => []),
          api<{items: Post[]}>("GET", "/community/posts?tab=discussion&sort=hot").then(r => r.data.items.map(discussion)).catch(() => []),
        ]).then(groups => ranked(groups.flat()));
    load.then(list => { if (current) setItems(list); })
      .catch((e) => {
        if (!current) return;
        if (e instanceof ApiError && e.code === "AUTH_REQUIRED") setNeedLogin(true);
        setItems([]);
      });
    return () => { current = false; };
  }, [loading, me, tab, reload]);
  if (loading) return <div className="feed-wrap" />;
  if (needLogin) {
    return (
      <div className="feed-empty feed-gate">
        <img src="/icons/duo-logo.webp" alt="" width={160} height={160} />
        <h1>{site?.main_work_title ?? "武凯凯武"}</h1>
        <p className="muted">当前为邀请制预览，请登录后观看。</p>
        <div className="row">
          <Link className="btn primary" to="/login">登录</Link>
          {!["invite_only", "invite_link"].includes(site?.registration_mode ?? "") && <Link className="btn" to="/register">注册</Link>}
        </div>
      </div>
    );
  }
  return (
    <div className="feed-wrap">
      <div className="feed-tabs" role="group" aria-label="首页内容">
        <button aria-pressed={tab === "recommend"} onClick={() => setTab("recommend")}>推荐</button>
        <button aria-pressed={tab === "featured"} onClick={() => setTab("featured")}>精选二创</button>
        {site?.weekly?.enabled && <Link className="feed-tab-link" to="/weekly" aria-label="每周必看"><img className="feed-tab-icon" src="/art/stickers/feat-weekly.webp" alt="" aria-hidden="true" decoding="async" /><span className="feed-tab-text">每周必看</span>{weeklyNew && <i className="nav-dot" aria-label="新一期已更新" />}</Link>}
        {site?.features.novels !== "disabled" && <Link className="feed-tab-link" to="/novels" aria-label="小说"><img className="feed-tab-icon" src="/art/stickers/feat-novels.webp" alt="" aria-hidden="true" decoding="async" /><span className="feed-tab-text">小说</span></Link>}
        <Link className="feed-tab-link" to="/podcasts" aria-label="播客"><img className="feed-tab-icon" src="/art/stickers/feat-podcasts.webp" alt="" aria-hidden="true" decoding="async" /><span className="feed-tab-text">播客</span></Link>
        {Date.now() < QUIZ_NEXT_AT && <button type="button" className="feed-tab-link" aria-disabled="true" onClick={() => setQuizTip(true)}>答题赏</button>}
        <PollTabLink place="home" />
      </div>
      {quizTip && (
        <div className="toast" role="status" style={{ position: "fixed", top: "30%", zIndex: 60 }}>
          下一场即将于 12 月 4 号中午 12 点开启
          <Link className="btn small" to="/quiz/history">历届纪录</Link>
        </div>
      )}
      <TipBanner />
      {items && <Feed key={`${tab}-${reload}`} items={items} onRefresh={() => setReload((n) => n + 1)} emptyText={tab === "recommend" ? "官方剧集发布后会出现在这里。" : "还没有精选二创，去“二创”看看粉丝作品吧。"} />}
    </div>
  );
}

export function ComingSoonPage({ title, text }: { title: string; text: string }) {
  return (
    <div className="stack">
      <h1>{title}</h1>
      <div className="empty">
        <Sticker name="nav-community" className="empty-sticker" />
        <h2>暂无内容</h2>
        <p>{text}</p>
      </div>
    </div>
  );
}

export function NotFoundPage() {
  return (
    <div className="empty">
      <Sticker name="empty" className="empty-sticker" />
      <h2>页面不存在</h2>
      <p>链接可能已失效。</p>
      <Link className="btn" to="/">返回首页</Link>
    </div>
  );
}
