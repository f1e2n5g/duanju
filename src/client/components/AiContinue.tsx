import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { api, ApiError, CSRF_HEADER, errorText } from "../api";
import { ERROR_DEFS, type ErrorCode } from "../../shared/errors";
import { useSession } from "../session";
import { BottomSheet } from "./Sheet";
import { EmailVerifyDialog, isEmailVerificationError, needsEmailVerification } from "./EmailVerifyDialog";
import { copyText, downloadBlob, renderShareImage, shareFileName, shareImage, shareText, type ShareCard } from "../aiShare";

type Len = "short" | "long";
interface Option { price: number; pricing: "full" | "free_first" | "rewrite_half"; target_chars: number }
interface Quote {
  enabled: boolean; configured: boolean; novel_enabled: boolean; budget_reached: boolean;
  balance: number; today_used: number; daily_max: number; options: Record<Len, Option>;
}
export interface Turn {
  id: string; parent_id: string | null; length: Len; direction: string; status: "running" | "done" | "stopped" | "failed";
  pricing: string; price: number; charged: number; output_text: string; output_chars: number; created_at: string;
  note?: string; live?: boolean;
}
export interface ThreadSummary { id: string; novel_id: string; novel_title?: string; chapter_no: number; title: string; turn_count: number; total_chars: number; last_preview: string; updated_at: string }
interface Result { status: Turn["status"]; charged: number; refunded: number; chars: number; note: string; balance: number }

const LEN_LABEL: Record<Len, string> = { short: "短篇 · 约1500字", long: "中篇 · 约3000字" };
const priceText = (o: Option) => (o.pricing === "free_first" ? "首次免费" : o.pricing === "rewrite_half" ? `半价 ${o.price} 积分` : `${o.price} 积分`);

async function readSse(res: Response, on: (event: string, data: any) => void) {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let sep: number;
    while ((sep = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      let ev = "message";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) ev = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (data) try { on(ev, JSON.parse(data)); } catch { /* ignore */ }
    }
  }
}

/** 一段续写的操作：复制、生成长图（可下载 / 系统分享） */
export function TurnShare({ card, compact }: { card: ShareCard; compact?: boolean }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [img, setImg] = useState<{ url: string; blob: Blob } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => { if (img) URL.revokeObjectURL(img.url); }, [img]);
  const flash = (t: string) => { setMsg(t); window.setTimeout(() => setMsg((m) => (m === t ? null : m)), 2000); };
  async function makeImage() {
    setBusy(true);
    try {
      const blob = await renderShareImage(card);
      setImg({ url: URL.createObjectURL(blob), blob });
    } catch { flash("生成图片失败，请稍后再试"); }
    finally { setBusy(false); }
  }
  return (
    <>
      <div className="ai-turn-actions">
        <button className="btn small ghost" onClick={async () => flash((await copyText(card.text)) ? "已复制正文" : "复制失败，请长按文字复制")}>复制</button>
        {!compact && <button className="btn small ghost" onClick={async () => flash((await copyText(shareText(card))) ? "已复制，可以直接粘贴分享" : "复制失败")}>复制分享文案</button>}
        <button className="btn small ghost" disabled={busy} onClick={() => void makeImage()}>{busy ? "生成中…" : "生成长图"}</button>
        {msg && <small className="muted">{msg}</small>}
      </div>
      {img && (
        <div className="ai-img-backdrop" role="dialog" aria-label="分享长图" onClick={() => setImg(null)}>
          <div className="ai-img-card" onClick={(e) => e.stopPropagation()}>
            <div className="ai-img-scroll"><img src={img.url} alt="AI 续写长图" /></div>
            <p className="muted" style={{ fontSize: 12, margin: 0 }}>手机上也可以长按图片保存</p>
            <div className="row" style={{ gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <button className="btn" onClick={() => setImg(null)}>关闭</button>
              <button className="btn" onClick={() => downloadBlob(img.blob, shareFileName(card))}>下载图片</button>
              <button className="btn primary" onClick={async () => { if (!(await shareImage(img.blob, card))) { downloadBlob(img.blob, shareFileName(card)); flash("此浏览器不支持直接分享，已改为下载图片"); } }}>分享</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** 阅读器里的「AI 续写」：像聊天一样一轮轮往下写，对话自动保存，随时回来接着写 */
export function AiContinueSheet({ novelId, novelTitle, chapterNo, initialThreadId, onClose, onNeedLogin }: { novelId: string; novelTitle: string; chapterNo: number; initialThreadId?: string | null; onClose: () => void; onNeedLogin: (m: string) => void }) {
  const { me, site } = useSession();
  const [view, setView] = useState<"chat" | "list">("chat");
  const [threads, setThreads] = useState<ThreadSummary[] | null>(null);
  const [thread, setThread] = useState<ThreadSummary | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [rewriteQuote, setRewriteQuote] = useState<Quote | null>(null);
  const [len, setLen] = useState<Len>("short");
  const [direction, setDirection] = useState("");
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [gate, setGate] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const liveIdRef = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const baseChapter = thread?.chapter_no ?? chapterNo;
  const lastTurn = [...turns].reverse().find((t) => (t.status === "done" || t.status === "stopped") && t.output_chars > 0 && !t.live) ?? null;

  const loadQuotes = useCallback(async (th: ThreadSummary | null, last: Turn | null) => {
    if (!me) return;
    const base = `/novels/${novelId}/continuations/quote?chapter_no=${th?.chapter_no ?? chapterNo}${th ? `&thread_id=${th.id}` : ""}`;
    try {
      setQuote((await api<Quote>("GET", base)).data);
      setRewriteQuote(last ? (await api<Quote>("GET", `${base}&parent_id=${last.id}`)).data : null);
    } catch (e) { setErr(errorText(e)); }
  }, [me, novelId, chapterNo]);

  const openThread = useCallback(async (id: string | null) => {
    setErr(null); setView("chat");
    if (!id) { setThread(null); setTurns([]); void loadQuotes(null, null); return; }
    try {
      const r = await api<{ thread: ThreadSummary; turns: Turn[] }>("GET", `/me/ai-threads/${id}`);
      setThread(r.data.thread); setTurns(r.data.turns);
      const last = [...r.data.turns].reverse().find((t) => (t.status === "done" || t.status === "stopped") && t.output_chars > 0) ?? null;
      void loadQuotes(r.data.thread, last);
    } catch (e) { setErr(errorText(e)); }
  }, [loadQuotes]);

  // 打开时：指定的对话 > 本章最近的一段对话 > 新对话
  useEffect(() => {
    if (!me) return;
    void (async () => {
      try {
        const r = await api<{ items: ThreadSummary[] }>("GET", `/me/ai-threads?novel_id=${novelId}`);
        setThreads(r.data.items);
        const pick = initialThreadId === "new" ? null : initialThreadId ?? r.data.items.find((t) => t.chapter_no === chapterNo)?.id ?? null;
        await openThread(pick);
      } catch (e) { setErr(errorText(e)); }
    })();
  }, [me, novelId, chapterNo, initialThreadId, openThread]);
  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight }); }, [turns]);

  async function send(parent: Turn | null) {
    if (!me) return onNeedLogin("登录后可以使用 AI 续写");
    if (needsEmailVerification(site, me, "ai")) return setGate(true);
    const q = parent ? rewriteQuote : quote;
    if (!q) return;
    const opt = q.options[len];
    if (opt.price > q.balance) return setErr(`积分不够：这次需要 ${opt.price}，你现在有 ${q.balance}，还差 ${opt.price - q.balance}。签到、读满 3 章、写书评、邀请好友都能赚积分。`);
    setErr(null); setRunning(true);
    const dir = direction.trim();
    const ac = new AbortController();
    abortRef.current = ac;
    liveIdRef.current = null;
    const tempId = `live-${Date.now()}`;
    const placeholder: Turn = { id: tempId, parent_id: parent?.id ?? null, length: len, direction: dir || (parent?.direction ?? ""), status: "running", pricing: opt.pricing, price: opt.price, charged: opt.price, output_text: "", output_chars: 0, created_at: new Date().toISOString(), live: true };
    setTurns((ts) => [...(parent ? ts.filter((t) => t.id !== parent.id) : ts), placeholder]);
    const patch = (fn: (t: Turn) => Turn) => setTurns((ts) => ts.map((t) => (t.id === tempId || t.id === liveIdRef.current ? fn(t) : t)));
    let newThread: string | null = thread?.id ?? null;
    try {
      const res = await fetch(`/api/v1/novels/${novelId}/continuations`, {
        method: "POST", credentials: "same-origin", signal: ac.signal,
        headers: { "Content-Type": "application/json", Accept: "text/event-stream", [CSRF_HEADER]: "1" },
        body: JSON.stringify({ chapter_no: baseChapter, thread_id: thread?.id ?? null, length: len, direction: dir, parent_id: parent?.id ?? null, expected_price: opt.price }),
      });
      if (!res.ok || !(res.headers.get("Content-Type") ?? "").includes("text/event-stream")) {
        const j = await res.json().catch(() => null);
        throw new ApiError((j?.error?.code ?? "INTERNAL_ERROR") as ErrorCode, j?.error?.message ?? ERROR_DEFS.INTERNAL_ERROR.message, res.status, j?.error?.details);
      }
      setDirection("");
      let ended = false;
      await readSse(res, (ev, data) => {
        if (ev === "meta") { liveIdRef.current = data.id; newThread = data.thread_id; patch((t) => ({ ...t, id: data.id })); }
        else if (ev === "t") patch((t) => ({ ...t, output_text: t.output_text + data.t }));
        else if (ev === "done" || ev === "error") {
          ended = true;
          const r = data as Result;
          patch((t) => ({ ...t, status: r.status, charged: r.charged, output_chars: r.chars, note: r.note, live: false }));
          if (ev === "error") setErr(r.note);
        }
      });
      if (!ended) setErr("连接中断了，已写出的内容会保存在对话里，没写完的会按规则退还积分");
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setTurns((ts) => ts.filter((t) => t.id !== tempId && t.id !== liveIdRef.current).concat(parent && !liveIdRef.current ? [parent] : []));
        if (isEmailVerificationError(e)) setGate(true);
        else setErr(errorText(e));
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
      // 重新读取：拿到服务器结算后的状态（停止时的扣分、对话标题等）
      if (newThread) window.setTimeout(() => void openThread(newThread).then(async () => {
        const r = await api<{ items: ThreadSummary[] }>("GET", `/me/ai-threads?novel_id=${novelId}`).catch(() => null);
        if (r) setThreads(r.data.items);
      }), liveIdRef.current ? 1200 : 0);
    }
  }

  async function removeThread(id: string) {
    if (!confirm("删除这段对话？删除后不能恢复（已扣的积分不会退回）。")) return;
    try {
      await api("DELETE", `/me/ai-threads/${id}`);
      setThreads((ts) => (ts ?? []).filter((t) => t.id !== id));
      if (thread?.id === id) void openThread(null);
    } catch (e) { setErr(errorText(e)); }
  }

  const head = (
    <div className="sheet-head">
      <b>✨ AI 续写</b>
      <span className="muted ellipsis">{view === "list" ? "我的续写对话" : thread ? thread.title : `新对话 · 接第 ${chapterNo} 章`}</span>
      <div className="row" style={{ flexWrap: "nowrap", gap: 4 }}>
        {me && view === "chat" && <button className="btn small ghost" disabled={running} onClick={() => setView("list")}>历史{threads?.length ? `(${threads.length})` : ""}</button>}
        {me && view === "chat" && thread && <button className="btn small ghost" disabled={running} onClick={() => void openThread(null)}>新对话</button>}
        {view === "list" && <button className="btn small ghost" onClick={() => setView("chat")}>返回</button>}
        <button className="btn small ghost" onClick={() => { abortRef.current?.abort(); onClose(); }} aria-label="关闭">✕</button>
      </div>
    </div>
  );

  let body: React.ReactNode;
  if (!me) body = <div className="stack"><p className="muted">登录后可以和 AI 一起把故事接着往下写，第一次免费。</p><button className="btn primary" onClick={() => onNeedLogin("登录后可以使用 AI 续写")}>登录</button></div>;
  else if (view === "list") {
    body = (
      <div className="stack">
        <button className="btn primary" onClick={() => void openThread(null)}>＋ 新开一段对话（接第 {chapterNo} 章）</button>
        {!threads ? <p className="muted">正在加载…</p> : threads.length === 0 ? <p className="muted">这部作品还没有续写对话。</p> : threads.map((t) => (
          <div key={t.id} className="ai-thread-row">
            <button className="ai-thread-open" onClick={() => void openThread(t.id)}>
              <b className="ellipsis">{t.title}</b>
              <small className="muted">接第 {t.chapter_no} 章 · {t.turn_count} 段 · {t.total_chars} 字 · {new Date(t.updated_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</small>
              {t.last_preview && <small className="muted ellipsis">{t.last_preview}…</small>}
            </button>
            <button className="btn small ghost subtle" onClick={() => void removeThread(t.id)} aria-label="删除对话">删除</button>
          </div>
        ))}
        <Link to="/me/ai" className="muted" style={{ fontSize: 12 }}>查看全部作品的续写对话 ›</Link>
      </div>
    );
  } else if (!quote) body = <p className="muted">{err ?? "正在加载…"}</p>;
  else if (!quote.novel_enabled) body = <p className="muted">作者关闭了这部作品的 AI 续写。</p>;
  else if (!quote.enabled || !quote.configured) body = <p className="muted">AI 续写暂未开放。</p>;
  else {
    const opt = quote.options[len];
    const left = quote.daily_max - quote.today_used;
    body = (
      <div className="ai-chat">
        <div className="ai-chat-list" ref={listRef}>
          {turns.length === 0 && (
            <div className="ai-chat-hint">
              <p>告诉 AI 你想看什么，它会接着第 {baseChapter} 章往下写；写完还可以一直追问「接着写」「让他们和好」……整段对话都会保存。</p>
              <div className="chips">
                {["让两人终于把话说开", "来一段甜甜的日常", "加一个意外的反转", "换成对方的视角"].map((x) => <button key={x} className="chip" onClick={() => setDirection(x)}>{x}</button>)}
              </div>
            </div>
          )}
          {turns.map((t, i) => (
            <div key={t.id} className="ai-turn">
              <div className="ai-bubble me">{t.direction || (i === 0 ? "按剧情自然往下写" : "接着写")}<small> · {t.length === "short" ? "短篇" : "中篇"}{t.parent_id ? " · 重写" : ""}</small></div>
              <div className={`ai-bubble bot ${t.status === "failed" ? "failed" : ""}`}>
                {t.output_text ? t.output_text.split(/\n+/).map((p, k) => <p key={k}>{p}</p>) : <p className="muted">{t.status === "failed" ? "这次没有写出来，积分已退还。" : "AI 正在构思…"}</p>}
                {t.live && <span className="ai-cont-caret" />}
                {!t.live && t.output_text && (
                  <>
                    <small className="muted ai-turn-meta">{t.output_chars} 字 · {t.charged > 0 ? `扣 ${t.charged} 积分` : "未扣积分"}{t.note ? ` · ${t.note}` : ""}</small>
                    <TurnShare card={{ novelTitle, chapterNo: baseChapter, direction: t.direction, text: t.output_text }} compact />
                    {lastTurn?.id === t.id && rewriteQuote && !running && <button className="btn small ghost" onClick={() => void send(t)}>不满意，重写这段（{priceText(rewriteQuote.options[len])}）</button>}
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
        {err && <div className="alert error" role="alert" onClick={() => setErr(null)}>{err}</div>}
        <div className="ai-composer">
          <div className="ai-len-group" role="group" aria-label="篇幅">
            {(["short", "long"] as Len[]).map((k) => <button key={k} className="chip ai-len-chip" aria-pressed={len === k} disabled={running} onClick={() => setLen(k)}><b>{LEN_LABEL[k]}</b><small>{priceText(quote.options[k])}</small></button>)}
          </div>
          <div className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
            <input value={direction} maxLength={100} disabled={running} placeholder={turns.length ? "接下来想看什么？留空就按剧情接着写" : "想看什么方向？（选填，最多 100 字）"}
              onChange={(e) => setDirection(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && !running) void send(null); }} style={{ flex: 1, minWidth: 0 }} />
            {running
              ? <button className="btn" onClick={() => abortRef.current?.abort()}>停止</button>
              : <button className="btn primary" disabled={left <= 0 || quote.budget_reached} onClick={() => void send(null)}>{turns.length ? "接着写" : "开始续写"}</button>}
          </div>
          <small className="muted">
            {opt.price === 0 ? "这次免费" : `这次花 ${opt.price}，剩 ${quote.balance - opt.price}`} · 今天还能写 {Math.max(0, left)} 次{quote.budget_reached ? " · 今日全站额度已用完" : ""}。失败或写不到一半全退；10 秒内停止全退。内容不公开（管理员可审查）。
          </small>
        </div>
      </div>
    );
  }
  return (
    <>
      <BottomSheet label="AI 续写" className="tall ai-sheet" onClose={() => { abortRef.current?.abort(); onClose(); }} head={head}>{body}</BottomSheet>
      <EmailVerifyDialog action={gate ? "ai" : null} onClose={() => setGate(false)} />
    </>
  );
}
