import { useCallback, useEffect, useRef, useState } from "react";
import { MentionText, useMentionPicker } from "./Mention";
import { api, errorText } from "../api";
import { useSession } from "../session";
import { BottomSheet } from "./Sheet";
import { ReplyBox } from "./ReplyBox";
import { Avatar } from "./Avatar";
import { ReportSheet } from "./ReportSheet";
import { EmailVerifyDialog, isEmailVerificationError, needsEmailVerification, type GatedAction } from "./EmailVerifyDialog";

interface C {
  id: string;
  author: { level?: number; display_name: string; is_official: boolean; avatar_url?: string | null };
  body_text: string;
  is_spoiler: boolean;
  status: string;
  is_mine: boolean;
  is_pinned: boolean;
  reply_count: number;
  like_count: number;
  liked: boolean;
  created_at: string;
  replies?: C[];
}

const ago = (s: string) => {
  const d = (Date.now() - new Date(s).getTime()) / 1000;
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  return new Date(s).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" });
};

function Item({ c, onReply, onAction, canReport = true, replying }: { c: C; onReply: (c: C) => void; onAction: (c: C, a: "like" | "delete" | "report") => void; canReport?: boolean; replying?: boolean }) {
  const [reveal, setReveal] = useState(!c.is_spoiler);
  return (
    <div className="cm">
      <div className="cm-head">
        <Avatar name={c.author.display_name || "?"} src={c.author.avatar_url} size={26} />
        <b>{c.author.display_name || "—"}</b>{c.author.level && <small className="tag member-badge" data-level={c.author.level}><img width="24" height="24" alt="" src={`/icons/rank-${c.author.level}.webp`}/> Lv.{c.author.level}</small>}
        {c.author.is_official && <span className="tag accent">官方</span>}
        {c.is_pinned && <span className="tag">置顶</span>}
        {c.status === "pending" && <span className="tag warn">审核中，仅自己可见</span>}
        <small className="muted">{ago(c.created_at)}</small>
      </div>
      {reveal ? <p className="cm-body"><MentionText text={c.body_text} /></p> : <button className="spoiler" onClick={() => setReveal(true)}>含剧透，点击查看</button>}
      {c.status === "published" && (
        <div className="cm-actions">
          <button className={c.liked ? "on" : ""} onClick={() => onAction(c, "like")}>♥ {c.like_count || ""}</button>
          <button className={replying ? "on" : ""} onClick={() => onReply(c)}>回复</button>
          {c.is_mine ? <button onClick={() => onAction(c, "delete")}>删除</button> : canReport ? <button onClick={() => onAction(c, "report")}>举报</button> : null}
        </div>
      )}
      {c.status === "pending" && c.is_mine && <div className="cm-actions"><button onClick={() => onAction(c, "delete")}>撤回</button></div>}
    </div>
  );
}

/** 评论区：kind = content（短剧 / 二创 / 贴吧帖子）或 podcast（播客，独立评论表，不支持举报） */
export function CommentsSheet({ contentId, title, onClose, onNeedLogin, inline, kind = "content" }: { contentId: string; title: string; onClose: (count: number | null) => void; onNeedLogin: (msg: string) => void; inline?: boolean; kind?: "content" | "podcast" }) {
  const base = kind === "podcast" ? `/podcasts/${contentId}/comments` : `/contents/${contentId}/comments`;
  const one = (id: string) => (kind === "podcast" ? `/podcast-comments/${id}` : `/comments/${id}`);
  const { me, site } = useSession();
  const [items, setItems] = useState<C[] | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [sort, setSort] = useState<"newest" | "popular">("newest");
  const [text, setText] = useState("");
  const [spoiler, setSpoiler] = useState(false);
  const [replyTo, setReplyTo] = useState<C | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const disabled = site?.features.comments === "disabled";
  const [gate, setGate] = useState<GatedAction | null>(null);
  const [reporting, setReporting] = useState<string | null>(null);
  const needVerify = needsEmailVerification(site, me, "comment");
  const inputRef = useRef<HTMLInputElement>(null);
  const mention = useMentionPicker(text, setText, inputRef);

  // 分页：「最新」用时间游标，「最热」用 offset；滚到底自动加载下一页
  const [next, setNext] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const pageQuery = (r: { meta: { next_cursor?: string | null } & Record<string, unknown> }) =>
    sort === "newest" ? (r.meta.next_cursor ? `cursor=${encodeURIComponent(r.meta.next_cursor)}` : null)
      : typeof r.meta.next_offset === "number" ? `offset=${r.meta.next_offset}` : null;
  const load = useCallback(async () => {
    try {
      const r = await api<{ items: C[]; total: number }>("GET", `${base}?sort=${sort}`);
      setItems(r.data.items);
      setTotal(r.data.total);
      setNext(pageQuery(r));
    } catch (e) { setMsg(errorText(e)); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, sort]);
  useEffect(() => { void load(); }, [load]);
  const loadMore = useCallback(async () => {
    if (!next || loadingMore) return;
    setLoadingMore(true);
    try {
      const r = await api<{ items: C[]; total: number }>("GET", `${base}?sort=${sort}&${next}`);
      setItems((old) => {
        const seen = new Set((old ?? []).map((x) => x.id));
        return [...(old ?? []), ...r.data.items.filter((x) => !seen.has(x.id))];
      });
      setTotal(r.data.total);
      setNext(pageQuery(r));
    } catch (e) { setMsg(errorText(e)); }
    finally { setLoadingMore(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, sort, next, loadingMore]);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !next) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) void loadMore(); }, { rootMargin: "240px" });
    io.observe(el);
    return () => io.disconnect();
  }, [next, loadMore]);
  // 点赞只改这一条，不重新加载（避免已翻过的页被收回）
  const patch = (id: string, f: (c: C) => C) => setItems((old) => old && old.map((c) => c.id === id ? f(c) : { ...c, replies: c.replies?.map((r) => r.id === id ? f(r) : r) }));

  async function submit() {
    if (!me) return onNeedLogin("登录后可以评论");
    if (needVerify) return setGate("comment");
    if (!text.trim()) return;
    try {
      const r = await api<{ message: string }>("POST", base, { body_text: text, is_spoiler: spoiler, parent_id: null });
      setText(""); setSpoiler(false);
      setMsg(r.data.message);
      await load();
    } catch (e) {
      if (isEmailVerificationError(e)) return setGate("comment");
      setMsg(errorText(e));
    }
  }

  /** 就地回复：成功回 true（清空回复框） */
  async function sendReply(target: C, body: string): Promise<boolean> {
    if (!me) { onNeedLogin("登录后可以回复"); return false; }
    if (needVerify) { setGate("comment"); return false; }
    try {
      const r = await api<{ message: string }>("POST", base, { body_text: body, is_spoiler: false, parent_id: target.id });
      setReplyTo(null);
      setMsg(r.data.message);
      await load();
      return true;
    } catch (e) {
      if (isEmailVerificationError(e)) setGate("comment"); else setMsg(errorText(e));
      return false;
    }
  }
  const openReply = (c: C) => {
    if (!me) return onNeedLogin("登录后可以回复");
    setReplyTo((cur) => (cur?.id === c.id ? null : c));
  };
  const replyBox = (c: C) => replyTo?.id === c.id && (
    <ReplyBox key={`rb-${c.id}`} name={c.author.display_name || "TA"} quote={c.body_text} onCancel={() => setReplyTo(null)} onSend={(t) => sendReply(c, t)} />
  );

  async function act(c: C, a: "like" | "delete" | "report") {
    if (!me) return onNeedLogin("登录后可以操作");
    try {
      if (a === "like") {
        await api(c.liked ? "DELETE" : "PUT", `${one(c.id)}/like`);
        return patch(c.id, (x) => ({ ...x, liked: !x.liked, like_count: Math.max(0, x.like_count + (x.liked ? -1 : 1)) }));
      }
      if (a === "delete" && confirm("确定删除这条评论？")) await api("DELETE", one(c.id));
      if (a === "report") return setReporting(c.id);
      await load();
    } catch (e) { setMsg(errorText(e)); }
  }

  const head = (
        <div className="sheet-head">
          <b>{total ?? ""} 条评论</b>
          {!inline && <span className="muted ellipsis">{title}</span>}
          <div className="row" style={{ flexWrap: "nowrap" }}>
            <span className="chips" role="group" aria-label="评论排序">
              <button className="chip" aria-pressed={sort === "newest"} onClick={() => setSort("newest")}>最新</button>
              <button className="chip" aria-pressed={sort === "popular"} onClick={() => setSort("popular")}>最热</button>
            </span>
            {!inline && <button className="btn small ghost" onClick={() => onClose(total)} aria-label="关闭">✕</button>}
          </div>
        </div>
  );
  const rest = (
      <>
        {msg && <div className="alert ok" role="status" onClick={() => setMsg(null)}>{msg}</div>}
        <div className="cm-list">
          {!items ? <p className="muted">正在加载…</p> : items.length === 0 ? <p className="muted" style={{ textAlign: "center", padding: 24 }}>还没有评论，来说第一句吧</p> : items.map((c) => (
            <div key={c.id}>
              <Item c={c} onReply={openReply} onAction={act} canReport={kind === "content"} replying={replyTo?.id === c.id} />
              {replyBox(c)}
              {c.replies && c.replies.length > 0 && <div className="cm-replies">{c.replies.map((r) => <div key={r.id}><Item c={r} onReply={openReply} onAction={act} canReport={kind === "content"} replying={replyTo?.id === r.id} />{replyBox(r)}</div>)}</div>}
            </div>
          ))}
          {items && items.length > 0 && (next ? (
            <div ref={sentinel} style={{ textAlign: "center", padding: 12 }}>
              <button className="btn small ghost" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? "正在加载…" : "加载更多评论"}</button>
            </div>
          ) : <p className="muted" style={{ textAlign: "center", padding: 12, fontSize: 12 }}>没有更多评论了</p>)}
        </div>
        {disabled ? <p className="muted" style={{ padding: 12 }}>评论暂未开放</p> : (
          <div className="cm-input">
            {!me ? (
              <button className="btn block cm-login" onClick={() => onNeedLogin("登录后可以评论")}>登录后参与评论</button>
            ) : (
              <>
                <div className="cm-input-row mention-wrap">
                  {mention.popup}
                  <input ref={inputRef} aria-label="评论内容" placeholder={needVerify ? "完成邮箱验证后即可评论" : "说点什么…输入 @ 可以提到别人"} maxLength={500} value={text}
                    onChange={(e) => { setText(e.target.value); mention.detect(); }}
                    onClick={mention.detect} onKeyUp={(e) => !["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(e.key) && mention.detect()}
                    onKeyDown={(e) => { if (mention.onKeyDown(e)) return; if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit(); }} />
                  <button type="button" className="btn small ghost cm-at" onClick={mention.start} aria-label="提到某人">@</button>
                  <button className="btn primary small cm-send" onClick={submit} disabled={!text.trim() && !needVerify}>发送</button>
                </div>
                {!inline && <label className="checks"><label><input type="checkbox" checked={spoiler} onChange={(e) => setSpoiler(e.target.checked)} />含剧透</label></label>}
              </>
            )}
          </div>
        )}
        <EmailVerifyDialog action={gate} onClose={() => setGate(null)} />
        {kind === "content" && <ReportSheet target={reporting ? { type: "comment", id: reporting } : null} onClose={() => setReporting(null)} onDone={setMsg} />}
      </>
  );
  if (inline) return <div className="card comments-inline" role="region" aria-label="评论">{head}{rest}</div>;
  return <BottomSheet label="评论" className="tall cm-sheet" onClose={() => onClose(total)} head={head}>{rest}</BottomSheet>;
}
