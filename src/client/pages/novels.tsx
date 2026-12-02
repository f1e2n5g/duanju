import { ReplyBox } from "../components/ReplyBox";
import { ShareToChatButton } from "../chat/entry";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api, ApiError, errorText } from "../api";
import { useSession } from "../session";
import { Avatar } from "../components/Avatar";
import { BottomSheet } from "../components/Sheet";
import { LoginSheet } from "../components/ReportSheet";
import { EmailVerifyDialog, isEmailVerificationError, needsEmailVerification, type GatedAction } from "../components/EmailVerifyDialog";
import {
  NOVEL_CATEGORIES,
  NOVEL_PUB_STATUS,
  NOVEL_UPDATE_STATUS,
  formatWordCount,
  novelCategoryInfo,
  type NovelPublicationStatus,
  type NovelUpdateStatus,
  type NovelVisibility,
} from "../../shared/novels";
import { latestLocalRead, loadLocalReadProgress } from "../novelPrefs";
import { AdultNotice } from "../components/AdultNotice";

export interface NovelSummary {
  id: string;
  ai_continue_enabled?: boolean;
  origin: "official" | "fan";
  title: string;
  synopsis: string;
  category: string;
  tags: string[];
  cover_url: string | null;
  author: {
    pen_name: string;
    display_name: string;
    is_official: boolean;
    identity_id: string | null;
    avatar_url: string | null;
    link_url?: string | null;
    link_note?: string;
  };
  series: { id: string; title: string | null; slug: string | null } | null;
  update_status: NovelUpdateStatus;
  publication_status: NovelPublicationStatus;
  visibility: NovelVisibility;
  is_adult?: boolean;
  reject_reason?: string | null;
  is_pinned: boolean;
  is_featured: boolean;
  is_mine: boolean;
  chapter_count: number;
  total_words: number;
  view_count: number;
  like_count: number;
  shelf_count: number;
  liked: boolean;
  in_shelf: boolean;
  last_chapter_no: number;
  last_chapter_title: string | null;
  last_chapter_at: string | null;
  published_at: string | null;
  version: number;
}

export interface ChapterMeta {
  id: string;
  chapter_no: number;
  title: string;
  word_count: number;
  status: string;
  reject_reason?: string | null;
  published_at: string | null;
}

interface ShelfNovel extends NovelSummary {
  read_chapter_no: number | null;
  read_scroll_ratio: number;
  read_at: string | null;
  has_update: boolean;
}

interface HistoryNovel extends NovelSummary {
  read_chapter_no: number;
  read_chapter_title: string;
  read_scroll_ratio: number;
  read_at: string;
}

interface NovelComment {
  id: string;
  chapter_no: number | null;
  author: { display_name: string; is_official: boolean; avatar_url?: string | null };
  body_text: string;
  is_spoiler: boolean;
  status: string;
  is_mine: boolean;
  is_pinned: boolean;
  reply_count: number;
  like_count: number;
  liked: boolean;
  created_at: string;
  replies?: NovelComment[];
}

function shortNum(n: number) {
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, "")}万`;
  return String(n);
}

const ago = (s: string | null) => {
  if (!s) return "";
  const d = (Date.now() - new Date(s).getTime()) / 1000;
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  return new Date(s).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" });
};

export function NovelCover({
  novel,
  badge,
}: {
  novel: { title: string; category: string; cover_url: string | null; author: { pen_name: string }; is_adult?: boolean };
  badge?: string | null;
}) {
  const cat = novelCategoryInfo(novel.category);
  const [imgErr, setImgErr] = useState(false);
  return (
    <div className="novel-cover-box">
      {novel.cover_url && !imgErr ? (
        <img src={novel.cover_url} alt={novel.title} loading="lazy" decoding="async" onError={() => setImgErr(true)} />
      ) : (
        <div className="novel-cover-art" style={{ background: cat.gradient }}>
          <span className="novel-cover-cat">{cat.label}</span>
          <b className="novel-cover-title">{novel.title}</b>
          <span className="novel-cover-pen">{novel.author.pen_name}</span>
        </div>
      )}
      {badge && <span className="novel-cover-badge">{badge}</span>}
      {novel.is_adult && <span className="novel-cover-adult">18+</span>}
    </div>
  );
}

export function NovelComments({
  novelId,
  chapterNo,
  paragraph,
  onNeedLogin,
  inline,
  onClose,
}: {
  novelId: string;
  chapterNo?: number | null;
  paragraph?: { index: number; quote: string };
  onNeedLogin: (msg: string) => void;
  inline?: boolean;
  onClose?: () => void;
}) {
  const { me, site } = useSession();
  const [items, setItems] = useState<NovelComment[] | null>(null);
  const [total, setTotal] = useState(0);
  const [sort, setSort] = useState<"newest" | "popular">("newest");
  const [scope, setScope] = useState<"all" | "chapter">(chapterNo ? "chapter" : "all");
  const [text, setText] = useState("");
  const [spoiler, setSpoiler] = useState(false);
  const [replyTo, setReplyTo] = useState<NovelComment | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [gate, setGate] = useState<GatedAction | null>(null);
  const disabled = site?.features.comments === "disabled";
  const needVerify = needsEmailVerification(site, me, "comment");

  const load = useCallback(async () => {
    try {
      const chQ = scope === "chapter" && chapterNo ? `&chapter_no=${chapterNo}` : "";
      const paraQ = paragraph ? `&paragraph_index=${paragraph.index}` : "";
      const r = await api<{ items: NovelComment[]; total: number }>("GET", `/novels/${novelId}/comments?sort=${sort}${chQ}${paraQ}`);
      setItems(r.data.items);
      setTotal(r.data.total);
    } catch (e) {
      setMsg(errorText(e));
    }
  }, [novelId, sort, scope, chapterNo, paragraph]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit() {
    if (!me) return onNeedLogin("登录后可以发表书评");
    if (needVerify) return setGate("comment");
    if (!text.trim()) return;
    try {
      const r = await api<{ message: string }>("POST", `/novels/${novelId}/comments`, {
        body_text: text,
        is_spoiler: spoiler,
        chapter_no: scope === "chapter" && chapterNo ? chapterNo : null,
        parent_id: null,
        paragraph_index: paragraph?.index ?? null,
      });
      setText("");
      setSpoiler(false);
      setMsg(r.data.message);
      await load();
    } catch (e) {
      if (isEmailVerificationError(e)) return setGate("comment");
      setMsg(errorText(e));
    }
  }

  async function sendReply(target: NovelComment, body: string): Promise<boolean> {
    if (!me) { onNeedLogin("登录后可以回复"); return false; }
    if (needVerify) { setGate("comment"); return false; }
    try {
      const r = await api<{ message: string }>("POST", `/novels/${novelId}/comments`, { body_text: body, is_spoiler: false, chapter_no: scope === "chapter" && chapterNo ? chapterNo : null, parent_id: target.id, paragraph_index: null });
      setReplyTo(null);
      setMsg(r.data.message);
      await load();
      return true;
    } catch (e) {
      if (isEmailVerificationError(e)) setGate("comment"); else setMsg(errorText(e));
      return false;
    }
  }
  const openReply = (c: NovelComment) => {
    if (!me) return onNeedLogin("登录后可以回复");
    setReplyTo((cur) => (cur?.id === c.id ? null : c));
  };
  const replyBox = (c: NovelComment) => replyTo?.id === c.id && (
    <ReplyBox key={`rb-${c.id}`} name={c.author.display_name || "TA"} quote={c.body_text} onCancel={() => setReplyTo(null)} onSend={(t) => sendReply(c, t)} />
  );

  async function act(c: NovelComment, a: "like" | "delete") {
    if (!me) return onNeedLogin("登录后可以操作");
    try {
      if (a === "like") await api(c.liked ? "DELETE" : "PUT", `/novel-comments/${c.id}/like`);
      if (a === "delete" && confirm("确定删除这条书评？")) await api("DELETE", `/novel-comments/${c.id}`);
      await load();
    } catch (e) {
      setMsg(errorText(e));
    }
  }

  const head = (
    <div className="sheet-head">
      <b>{total} 条{paragraph ? "段评" : "书评"}</b>
      <div className="row" style={{ flexWrap: "nowrap", gap: 6 }}>
        {chapterNo && !paragraph && (
          <span className="chips" role="group" aria-label="书评范围">
            <button className="chip" aria-pressed={scope === "chapter"} onClick={() => setScope("chapter")}>本章</button>
            <button className="chip" aria-pressed={scope === "all"} onClick={() => setScope("all")}>全书</button>
          </span>
        )}
        <span className="chips" role="group" aria-label="排序">
          <button className="chip" aria-pressed={sort === "newest"} onClick={() => setSort("newest")}>最新</button>
          <button className="chip" aria-pressed={sort === "popular"} onClick={() => setSort("popular")}>最热</button>
        </span>
        {!inline && onClose && (
          <button className="btn small ghost" onClick={onClose} aria-label="关闭">✕</button>
        )}
      </div>
    </div>
  );

  const renderItem = (c: NovelComment, onReply: (x: NovelComment) => void) => (
    <div className="cm" key={c.id}>
      <div className="cm-head">
        <Avatar name={c.author.display_name || "?"} src={c.author.avatar_url} size={26} />
        <b>{c.author.display_name || "—"}</b>
        {c.author.is_official && <span className="tag accent">官方</span>}
        {c.is_pinned && <span className="tag">置顶</span>}
        {c.chapter_no && <span className="tag">第 {c.chapter_no} 章</span>}
        {c.status === "pending" && <span className="tag warn">审核中</span>}
        <small className="muted">{ago(c.created_at)}</small>
      </div>
      <p className="cm-body">{c.is_spoiler ? "【剧透预警】" + c.body_text : c.body_text}</p>
      {c.status === "published" && (
        <div className="cm-actions">
          <button className={c.liked ? "on" : ""} onClick={() => void act(c, "like")}>♥ {c.like_count || ""}</button>
          <button className={replyTo?.id === c.id ? "on" : ""} onClick={() => onReply(c)}>回复</button>
          {c.is_mine && <button onClick={() => void act(c, "delete")}>删除</button>}
        </div>
      )}
      {c.status === "pending" && c.is_mine && (
        <div className="cm-actions">
          <button onClick={() => void act(c, "delete")}>撤回</button>
        </div>
      )}
    </div>
  );

  const body = (
    <>
      {msg && (
        <div className="alert ok" role="status" onClick={() => setMsg(null)}>
          {msg}
        </div>
      )}
      {paragraph && <blockquote className="reader-paragraph-quote">{paragraph.quote}</blockquote>}
      <div className="cm-list">
        {!items ? (
          <p className="muted">正在加载…</p>
        ) : items.length === 0 ? (
          <p className="muted" style={{ textAlign: "center", padding: 20 }}>
            还没有书评，写下你的第一条想法吧
          </p>
        ) : (
          items.map((c) => (
            <div key={c.id}>
              {renderItem(c, openReply)}
              {replyBox(c)}
              {c.replies && c.replies.length > 0 && (
                <div className="cm-replies">{c.replies.map((r) => <div key={r.id}>{renderItem(r, openReply)}{replyBox(r)}</div>)}</div>
              )}
            </div>
          ))
        )}
      </div>
      {disabled ? (
        <p className="muted" style={{ padding: 8 }}>评论暂未开放</p>
      ) : (
        <div className="cm-input">
          {!me ? (
            <button className="btn block cm-login" onClick={() => onNeedLogin("登录后发表书评")}>
              登录后写书评
            </button>
          ) : (
            <>
              <div className="cm-input-row">
                <input
                  aria-label="书评内容"
                  placeholder={needVerify ? "完成邮箱验证后可发表书评" : "聊聊剧情或角色…（最多 500 字）"}
                  maxLength={500}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && void submit()}
                />
                <button className="btn primary small cm-send" onClick={() => void submit()} disabled={!text.trim() && !needVerify}>
                  发送
                </button>
              </div>
              <label className="checks">
                <label>
                  <input type="checkbox" checked={spoiler} onChange={(e) => setSpoiler(e.target.checked)} />
                  含剧透提醒
                </label>
              </label>
            </>
          )}
        </div>
      )}
      <EmailVerifyDialog action={gate} onClose={() => setGate(null)} />
    </>
  );

  if (inline) return <div className="card comments-inline">{head}{body}</div>;
  return (
    <BottomSheet label="书评" className="tall cm-sheet" onClose={() => onClose?.()} head={head}>
      {body}
    </BottomSheet>
  );
}

/** 红果/番茄式小说书城与书架页 (/novels) */
export function NovelsHomePage() {
  const { me, site, loading } = useSession();
  const [params, setParams] = useSearchParams();
  const tab = (["store", "shelf", "history"].includes(params.get("tab") ?? "") ? params.get("tab") : "store") as "store" | "shelf" | "history";

  const [q, setQ] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [category, setCategory] = useState("");
  const [origin, setOrigin] = useState<"" | "official" | "fan">("");
  const [status, setStatus] = useState<"" | "ongoing" | "completed">("");
  const [sort, setSort] = useState<"hot" | "updated" | "new" | "words">("hot");

  const [items, setItems] = useState<NovelSummary[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [shelf, setShelf] = useState<ShelfNovel[] | null>(null);
  const [history, setHistory] = useState<HistoryNovel[] | null>(null);
  const [editingShelf, setEditingShelf] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [needLogin, setNeedLogin] = useState(false);

  const localLatest = useMemo(() => latestLocalRead(), []);
  const localMap = useMemo(() => loadLocalReadProgress(), []);

  const setTab = (next: "store" | "shelf" | "history") => {
    setParams(next === "store" ? {} : { tab: next }, { replace: true });
  };

  const loadStore = useCallback(
    async (more?: string | null) => {
      try {
        const qs = new URLSearchParams({ sort });
        if (searchTerm) qs.set("q", searchTerm);
        if (category) qs.set("category", category);
        if (origin) qs.set("origin", origin);
        if (status) qs.set("status", status);
        if (more) qs.set("cursor", more);
        const r = await api<{ items: NovelSummary[] }>("GET", `/novels?${qs.toString()}`);
        setItems((prev) => (more && prev ? [...prev, ...r.data.items] : r.data.items));
        setCursor(r.meta.next_cursor ?? null);
        setErr(null);
      } catch (e) {
        if (e instanceof ApiError && e.code === "AUTH_REQUIRED") setNeedLogin(true);
        else setErr(errorText(e));
        setItems([]);
      }
    },
    [sort, searchTerm, category, origin, status],
  );

  const loadShelf = useCallback(async () => {
    if (!me) {
      setShelf([]);
      setHistory([]);
      return;
    }
    try {
      const r = await api<{ shelf: ShelfNovel[]; history: HistoryNovel[] }>("GET", "/me/bookshelf");
      setShelf(r.data.shelf);
      setHistory(r.data.history);
    } catch {
      setShelf([]);
      setHistory([]);
    }
  }, [me]);

  useEffect(() => {
    if (loading) return;
    if (tab === "store") {
      setItems(null);
      void loadStore();
    } else {
      void loadShelf();
    }
  }, [loading, me, tab, loadStore, loadShelf]);

  useEffect(() => {
    if (!loading && me) void loadShelf();
  }, [loading, me, loadShelf]);

  if (loading) return <p className="muted">正在加载…</p>;
  if (needLogin) {
    return (
      <div className="empty">
        <h2>武凯凯武小说馆</h2>
        <p className="muted">当前为邀请制预览，登录后即可阅读小说与同人文。</p>
        <Link className="btn primary" to="/login" state={{ from: "/novels" }}>登录</Link>
      </div>
    );
  }

  const resume = history?.[0]
    ? { id: history[0].id, title: history[0].title, chNo: history[0].read_chapter_no, chTitle: history[0].read_chapter_title }
    : localLatest
      ? { id: localLatest.novel_id, title: localLatest.novel_title, chNo: localLatest.chapter_no, chTitle: localLatest.chapter_title }
      : null;

  const fanEnabled = site?.features.novel_fan_publish !== "disabled";

  return (
    <div className="novel-shell">
      <header className="novel-head">
        <div>
          <div className="row" style={{ gap: 8, marginBottom: 4 }}>
            <Link to="/" className="btn small ghost">‹ 刷短剧</Link>
            <span className="tag accent">番茄 / 红果阅读模式</span>
          </div>
          <h1>小说书城</h1>
          <p className="novel-head-sub">官方番外与粉丝同人文，支持 6 种护眼色调、字号排版与翻页定制</p>
        </div>
        <div className="novel-head-actions">
          {fanEnabled && (
            <Link to="/me/novels" className="btn primary">✍ 我要写小说</Link>
          )}
          {site?.features.ai_continue === "available" && (
            <Link to="/me/ai" className="btn">✨ AI 续写</Link>
          )}
          {me?.staff && (
            <Link to="/admin/novels" className="btn ghost">后台管理</Link>
          )}
        </div>
      </header>

      <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <div className="community-tabs" role="group" aria-label="小说栏目">
          <button aria-pressed={tab === "store"} onClick={() => setTab("store")}>书城</button>
          <button aria-pressed={tab === "shelf"} onClick={() => setTab("shelf")}>
            书架{shelf?.length ? ` (${shelf.length})` : ""}
          </button>
          <button aria-pressed={tab === "history"} onClick={() => setTab("history")}>最近阅读</button>
        </div>
      </div>

      {resume && tab === "store" && (
        <Link to={`/novels/${resume.id}/read/${resume.chNo}`} className="novel-resume-bar">
          <div className="novel-resume-info">
            <small>继续阅读</small>
            <b>《{resume.title}》 · 第 {resume.chNo} 章 {resume.chTitle}</b>
          </div>
          <span className="btn small primary">接着读 ›</span>
        </Link>
      )}
      {resume && tab === "store" && site?.features.ai_continue === "available" && (
        <Link to={`/novels/${resume.id}/read/${resume.chNo}?ai=new`} className="novel-ai-cta">
          <span className="novel-ai-cta-icon">✨</span>
          <span><b>等不及更新？让 AI 接着写</b><small>《{resume.title}》第 {resume.chNo} 章之后的剧情，你来定 · 首次免费</small></span>
          <span className="novel-ai-cta-go">试试 ›</span>
        </Link>
      )}

      {err && <div className="alert error" role="alert">{err}</div>}

      {tab === "store" && (
        <>
          <form
            className="novel-search-row"
            onSubmit={(e) => {
              e.preventDefault();
              setSearchTerm(q.trim());
            }}
          >
            <input
              type="search"
              value={q}
              placeholder="搜书名、作者笔名或简介关键词…"
              aria-label="搜索小说"
              onChange={(e) => setQ(e.target.value)}
            />
            <button className="btn">搜索</button>
            {searchTerm && (
              <button type="button" className="btn ghost" onClick={() => { setQ(""); setSearchTerm(""); }}>
                清空
              </button>
            )}
          </form>

          <div className="novel-filter-bar">
            <div className="novel-cat-row" role="group" aria-label="分类筛选">
              <button className="chip" aria-pressed={category === ""} onClick={() => setCategory("")}>全部分类</button>
              {NOVEL_CATEGORIES.map((c) => (
                <button key={c.key} className="chip" aria-pressed={category === c.key} onClick={() => setCategory(c.key)}>
                  {c.label}
                </button>
              ))}
            </div>
            <div className="novel-subfilters">
              <span className="chips" role="group" aria-label="来源与状态">
                <button className="chip" aria-pressed={origin === ""} onClick={() => setOrigin("")}>全部</button>
                <button className="chip" aria-pressed={origin === "official"} onClick={() => setOrigin("official")}>官方</button>
                <button className="chip" aria-pressed={origin === "fan"} onClick={() => setOrigin("fan")}>同人</button>
                <button className="chip" aria-pressed={status === "completed"} onClick={() => setStatus(status === "completed" ? "" : "completed")}>
                  只看已完结
                </button>
              </span>
              <span className="chips" role="group" aria-label="排序">
                {([
                  ["hot", "最热"],
                  ["updated", "最近更新"],
                  ["new", "新书"],
                  ["words", "字数"],
                ] as const).map(([k, label]) => (
                  <button key={k} className="chip" aria-pressed={sort === k} onClick={() => setSort(k)}>
                    {label}
                  </button>
                ))}
              </span>
            </div>
          </div>

          {!items ? (
            <p className="muted">正在加载书城…</p>
          ) : items.length === 0 ? (
            <div className="empty">
              <h2>暂时还没有小说</h2>
              <p className="muted">可以切换筛选条件，或者点击右上角「我要写小说」发表第一部作品。</p>
              {fanEnabled && <Link className="btn primary" to="/me/novels">去写第一本</Link>}
            </div>
          ) : (
            <>
              <div className="novel-grid">
                {items.map((n) => (
                  <Link key={n.id} to={`/novels/${n.id}`} className="novel-card">
                    <NovelCover novel={n} badge={n.visibility === "owner_only" ? "仅站长可见" : n.is_pinned ? "置顶" : n.is_featured ? "精选" : null} />
                    <div className="novel-card-body">
                      <div className="novel-card-title">
                        <span className="ellipsis">{n.title}</span>
                      </div>
                      <div className="novel-card-author">
                        {n.origin === "official" ? <span className="tag accent">官方</span> : <span className="tag">同人</span>}
                        {n.visibility === "owner_only" && <span className="tag warn">仅站长可见</span>}
                        <span>{n.author.pen_name}</span>
                        <span>· {NOVEL_UPDATE_STATUS[n.update_status]}</span>
                      </div>
                      <div className="novel-card-syn">{n.synopsis || "暂无简介，点击进入阅读正文…"}</div>
                      <div className="novel-card-foot">
                        <span className="tag">{novelCategoryInfo(n.category).label}</span>
                        <span>
                          {n.chapter_count} 章 · {formatWordCount(n.total_words)}
                        </span>
                      </div>
                    </div>
                  </Link>
                ))}
              </div>
              {cursor && (
                <button className="btn ghost" onClick={() => void loadStore(cursor)}>
                  加载更多小说
                </button>
              )}
            </>
          )}
        </>
      )}

      {tab === "shelf" && (
        !me ? (
          <div className="empty">
            <h2>我的小说书架</h2>
            <p className="muted">登录后可将喜欢的小说加入书架，并在多设备同步阅读进度。</p>
            <Link className="btn primary" to="/login" state={{ from: "/novels?tab=shelf" }}>立即登录</Link>
          </div>
        ) : !shelf ? (
          <p className="muted">正在加载书架…</p>
        ) : shelf.length === 0 ? (
          <div className="empty">
            <h2>书架空空如也</h2>
            <p className="muted">在书城或阅读器里点「加入书架」，追更的书就会出现在这里。</p>
            <button className="btn primary" onClick={() => setTab("store")}>去书城逛逛</button>
          </div>
        ) : (
          <div className="stack">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <small className="muted">共收藏 {shelf.length} 本小说</small>
              <button className="btn small ghost" onClick={() => setEditingShelf((x) => !x)}>
                {editingShelf ? "完成整理" : "整理书架"}
              </button>
            </div>
            <div className="cover-grid">
              {shelf.map((n) => {
                const targetCh = n.read_chapter_no ?? 1;
                const to = n.chapter_count > 0 ? `/novels/${n.id}/read/${targetCh}` : `/novels/${n.id}`;
                return (
                  <div key={n.id} style={{ position: "relative" }}>
                    {editingShelf && (
                      <button
                        type="button"
                        className="novel-shelf-remove"
                        onClick={async () => {
                          await api("DELETE", `/novels/${n.id}/shelf`);
                          await loadShelf();
                        }}
                      >
                        移除
                      </button>
                    )}
                    <Link to={to} className="novel-shelf-card">
                      <NovelCover novel={n} badge={n.has_update ? "有更新" : null} />
                      <b>{n.title}</b>
                      <small>{n.read_chapter_no ? `读至第 ${n.read_chapter_no}/${n.chapter_count} 章` : `共 ${n.chapter_count} 章 · 未读`}</small>
                    </Link>
                  </div>
                );
              })}
            </div>
          </div>
        )
      )}

      {tab === "history" && (
        !me ? (
          Object.keys(localMap).length === 0 ? (
            <div className="empty"><p>还没有本地阅读记录。</p></div>
          ) : (
            <ul className="list card">
              {Object.values(localMap)
                .sort((a, b) => b.updated_at - a.updated_at)
                .map((h) => (
                  <li key={h.novel_id}>
                    <div>
                      <Link to={`/novels/${h.novel_id}/read/${h.chapter_no}`}><b>《{h.novel_title}》</b></Link>
                      <div className="muted">第 {h.chapter_no} 章 · {h.chapter_title}</div>
                    </div>
                    <Link className="btn small" to={`/novels/${h.novel_id}/read/${h.chapter_no}`}>续读</Link>
                  </li>
                ))}
            </ul>
          )
        ) : !history ? (
          <p className="muted">正在加载…</p>
        ) : history.length === 0 ? (
          <div className="empty"><p>还没有阅读记录，去书城挑一本开始读吧。</p></div>
        ) : (
          <ul className="list card">
            {history.map((h) => (
              <li key={h.id}>
                <div style={{ minWidth: 0 }}>
                  <Link to={`/novels/${h.id}/read/${h.read_chapter_no}`}><b>{h.title}</b></Link>
                  <div className="muted">
                    读至第 {h.read_chapter_no} 章 {h.read_chapter_title} · {ago(h.read_at)}
                  </div>
                </div>
                <Link className="btn small primary" to={`/novels/${h.id}/read/${h.read_chapter_no}`}>续读</Link>
              </li>
            ))}
          </ul>
        )
      )}
    </div>
  );
}

/** 小说详情页 (/novels/:id) */
export function NovelDetailPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const { me, loading, site } = useSession();
  const [novel, setNovel] = useState<NovelSummary | null>(null);
  const [chapters, setChapters] = useState<ChapterMeta[]>([]);
  const [progress, setProgress] = useState<{ chapter_no: number; scroll_ratio: number } | null>(null);
  const [desc, setDesc] = useState(false);
  const [chFilter, setChFilter] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [loginAsk, setLoginAsk] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const r = await api<{ novel: NovelSummary; chapters: ChapterMeta[]; progress: { chapter_no: number; scroll_ratio: number } | null }>(
        "GET",
        `/novels/${id}`,
      );
      setNovel(r.data.novel);
      setChapters(r.data.chapters);
      setProgress(r.data.progress);
      setErr(null);
    } catch (e) {
      setErr(e instanceof ApiError && e.code === "AUTH_REQUIRED" ? "login" : errorText(e));
    }
  }, [id]);

  useEffect(() => {
    if (!loading) void load();
  }, [loading, me, load]);

  if (loading) return <p className="muted">正在加载…</p>;
  if (err === "login") {
    return (
      <div className="empty">
        <h2>登录后阅读</h2>
        <p className="muted">当前为邀请制预览，请先登录。</p>
        <Link className="btn primary" to="/login" state={{ from: `/novels/${id}` }}>登录</Link>
      </div>
    );
  }
  if (err) return <div className="empty"><h2>{err}</h2><Link className="btn" to="/novels">返回书城</Link></div>;
  if (!novel) return <p className="muted">正在加载…</p>;

  const localProg = loadLocalReadProgress()[novel.id];
  const resumeCh = progress?.chapter_no ?? localProg?.chapter_no ?? chapters[0]?.chapter_no ?? 1;
  const hasProgress = !!(progress?.chapter_no || localProg?.chapter_no);
  const filteredChs = (desc ? [...chapters].reverse() : chapters).filter(
    (c) => !chFilter.trim() || c.title.includes(chFilter.trim()) || String(c.chapter_no).includes(chFilter.trim()),
  );

  async function toggleShelf() {
    if (!me) return setLoginAsk("登录后可加入书架");
    if (!novel) return;
    try {
      const r = await api<{ in_shelf: boolean; shelf_count: number }>(novel.in_shelf ? "DELETE" : "PUT", `/novels/${novel.id}/shelf`);
      setNovel({ ...novel, in_shelf: r.data.in_shelf, shelf_count: r.data.shelf_count });
      setMsg(r.data.in_shelf ? "已加入书架" : "已移出书架");
    } catch (e) {
      setMsg(errorText(e));
    }
  }

  async function toggleLike() {
    if (!me) return setLoginAsk("登录后可点赞");
    if (!novel) return;
    try {
      const r = await api<{ liked: boolean; like_count: number }>(novel.liked ? "DELETE" : "PUT", `/novels/${novel.id}/like`);
      setNovel({ ...novel, liked: r.data.liked, like_count: r.data.like_count });
    } catch (e) {
      setMsg(errorText(e));
    }
  }

  async function share() {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      setMsg("书籍链接已复制");
    } catch {
      setMsg(url);
    }
  }

  return (
    <div className="stack">
      <AdultNotice key={novel.id} novelId={novel.id} isAdult={!!novel.is_adult} onLeave={() => nav("/novels")} />
      <div className="row" style={{ justifyContent: "space-between" }}>
        <Link to="/novels" className="muted back-link">‹ 返回小说书城</Link>
        {novel.is_mine && (
          <Link to={`/me/novels/${novel.id}`} className="btn small">编辑 / 传新章</Link>
        )}
      </div>

      {novel.visibility === "owner_only" && (
        <div className="alert warn">
          当前为「仅站长可见」模式，仅站长本人可见；普通访客、会员与其他管理员均无法访问。准备公开时可前往后台「小说管理」一键对外公开。
        </div>
      )}

      {novel.publication_status !== "published" && (
        <div className="alert warn">
          当前状态：{NOVEL_PUB_STATUS[novel.publication_status]}
          {novel.reject_reason ? `（原因：${novel.reject_reason}）` : ""}
        </div>
      )}

      <section className="novel-hero">
        {novel.cover_url && <img className="novel-hero-bg" src={novel.cover_url} alt="" />}
        <div className="novel-hero-inner">
          <div className="novel-hero-cover">
            <NovelCover novel={novel} />
          </div>
          <div className="novel-hero-info">
            <div className="row" style={{ gap: 6 }}>
              <span className={`tag ${novel.origin === "official" ? "accent" : ""}`}>
                {novel.origin === "official" ? "官方作品" : "粉丝同人"}
              </span>
              {novel.is_adult && <span className="tag adult">18+ 限制级</span>}
              {novel.visibility === "owner_only" && <span className="tag warn">仅站长可见</span>}
              <span className="tag">{novelCategoryInfo(novel.category).label}</span>
              <span className="tag">{NOVEL_UPDATE_STATUS[novel.update_status]}</span>
            </div>
            <h1>{novel.title}</h1>
            <div className="novel-hero-meta">
              <span>
                作者：
                {novel.author.link_url ? (
                  <a href={novel.author.link_url} target="_blank" rel="noopener noreferrer nofollow" style={{ color: "#fff" }}>
                    <b>{novel.author.pen_name}</b> ↗
                  </a>
                ) : novel.author.identity_id ? (
                  <Link to={`/u/${novel.author.identity_id}`} style={{ color: "#fff" }}>
                    <b>{novel.author.pen_name}</b>
                  </Link>
                ) : (
                  <b>{novel.author.pen_name}</b>
                )}
              </span>
              <span>{formatWordCount(novel.total_words)}</span>
              <span>共 {novel.chapter_count} 章</span>
              <span>{shortNum(novel.view_count)} 阅读</span>
              <span>{shortNum(novel.shelf_count)} 在读</span>
            </div>
            {novel.author.link_url && novel.author.link_note && (
              <div>
                <a className="tag accent" href={novel.author.link_url} target="_blank" rel="noopener noreferrer nofollow">
                  {novel.author.link_note}
                </a>
              </div>
            )}
            {novel.series?.slug && (
              <div>
                <Link className="tag accent" to={`/series/${novel.series.slug}`}>
                  关联短剧：#{novel.series.title}
                </Link>
              </div>
            )}
            <div className="novel-hero-actions">
              {chapters.length > 0 ? (
                <button
                  className="btn primary"
                  onClick={() => nav(`/novels/${novel.id}/read/${resumeCh}`)}
                >
                  {hasProgress ? `继续阅读 · 第 ${resumeCh} 章` : "开始阅读"}
                </button>
              ) : (
                <button className="btn primary" disabled>暂无已发布章节</button>
              )}
              {novel.publication_status === "published" && (
                <>
                  <button className={`btn ${novel.in_shelf ? "primary" : ""}`} onClick={() => void toggleShelf()}>
                    {novel.in_shelf ? "✓ 已在书架" : "+ 加入书架"}
                  </button>
                  <button className={`btn ${novel.liked ? "primary" : ""}`} onClick={() => void toggleLike()}>
                    ♥ {novel.like_count || "点赞"}
                  </button>
                  {novel.visibility !== "owner_only" && <ShareToChatButton share={{ type: "novel", id: novel.id, title: novel.title }} className="btn" label="💬 分享" />}
                </>
              )}
              <button className="btn ghost" onClick={() => void share()}>分享</button>
            </div>
            {chapters.length > 0 && novel.publication_status === "published" && novel.visibility !== "owner_only" && novel.ai_continue_enabled !== false && site?.features.ai_continue === "available" && (
              <button className="novel-ai-cta" onClick={() => nav(`/novels/${novel.id}/read/${hasProgress ? resumeCh : chapters[chapters.length - 1]!.chapter_no}?ai=new`)}>
                <span className="novel-ai-cta-icon">✨</span>
                <span><b>AI 续写</b><small>{hasProgress ? `接着第 ${resumeCh} 章往下写` : `接着最新第 ${chapters[chapters.length - 1]!.chapter_no} 章往下写`}，想看什么剧情你说了算 · 首次免费</small></span>
                <span className="novel-ai-cta-go">去写 ›</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {msg && (
        <div className="alert ok" role="status" onClick={() => setMsg(null)}>
          {msg}
        </div>
      )}

      <section className="card stack">
        <h2>简介</h2>
        <p style={{ whiteSpace: "pre-wrap", margin: 0 }}>{novel.synopsis || "作者还没有写简介。"}</p>
        {novel.tags.length > 0 && (
          <div className="novel-tags">
            {novel.tags.map((t) => (
              <span key={t} className="tag">#{t}</span>
            ))}
          </div>
        )}
      </section>

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>目录 · 共 {chapters.length} 章</h2>
          <div className="row" style={{ gap: 8 }}>
            {chapters.length > 8 && (
              <input
                type="search"
                value={chFilter}
                placeholder="搜章节号或标题"
                aria-label="筛选章节"
                onChange={(e) => setChFilter(e.target.value)}
                style={{ minHeight: 34, width: 160, padding: "4px 10px" }}
              />
            )}
            {chapters.length > 1 && (
              <button className="btn small ghost" onClick={() => setDesc(!desc)}>
                {desc ? "正序" : "倒序"}
              </button>
            )}
          </div>
        </div>
        {filteredChs.length === 0 ? (
          <p className="muted">没有匹配的章节。</p>
        ) : (
          <div className="novel-chapters-grid">
            {filteredChs.map((ch) => (
              <Link
                key={ch.id}
                to={`/novels/${novel.id}/read/${ch.chapter_no}`}
                className={`novel-ch-item ${ch.chapter_no === resumeCh && hasProgress ? "current" : ""}`}
              >
                <span className="ellipsis">
                  第 {ch.chapter_no} 章 · {ch.title}
                </span>
                <small>{formatWordCount(ch.word_count)}</small>
              </Link>
            ))}
          </div>
        )}
      </section>

      {novel.publication_status === "published" && (
        <NovelComments novelId={novel.id} inline onNeedLogin={setLoginAsk} />
      )}

      <LoginSheet text={loginAsk} next={`/novels/${novel.id}`} onClose={() => setLoginAsk(null)} />
    </div>
  );
}
