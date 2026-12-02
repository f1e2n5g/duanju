import {SHOWCASE_LIMIT} from "../../shared/chat-showcase";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router";
import { api, ApiError, CSRF_HEADER, errorText } from "../api";
import { useSession } from "../session";
import { Avatar } from "../components/Avatar";
import { PhotoViewer } from "../components/PhotoViewer";
import { prepareImage } from "../components/PostMedia";
import { chatUnreadChanged } from "./unread";
import { UiIcon } from "../components/UiIcon";
import "./chat.css";

// ── 类型 ────────────────────────────────────────────────────────
interface ConvItem {
  id: string; kind: "dm" | "group" | "official"; status: string; title: string; avatar_url: string | null;
  peer: { profile_id: string | null; name: string | null; login_name: string | null } | null;
  member_count: number; last_preview: string; last_message_at: string; unread: number; muted: boolean; pinned: boolean; role: string; mentioned?: boolean;
}
interface Member { profile_id: string | null; name: string; nickname?: string | null; login_name: string; avatar_url: string | null; role: string; me: boolean; muted_until?: string | null }
interface ConvDetail {
  id: string; kind: "dm" | "group" | "official"; status: string; title: string; announcement: string; member_count: number; max_members: number; mute_all: boolean; last_seq: number; group_no: number | null; has_password: boolean;
  me: { role: string; last_read_seq: number; muted: boolean; pinned: boolean; can_manage: boolean; is_owner: boolean };
  peer: { profile_id: string | null; name: string; login_name: string; avatar_url: string | null; blocked_by_me: boolean; blocked_me: boolean } | null;
  members: Member[];
  pinned_message?: Msg | null; join_approval?: boolean; pending_requests?: number; peer_read_seq?: number | null; my_muted_until?: string | null;
}
interface Reaction { emoji: string; count: number; mine: boolean }
const REACTS: Record<string, string> = { like: "👍", heart: "❤️", laugh: "😂", wow: "😮", cry: "😢", fire: "🔥" };
interface ShareCard { type: string; id: string; title: string; cover: string | null; url: string; label: string; rarity?: string; card_id?: string }
interface Msg {
  id: string; seq: number; kind: "text" | "image" | "voice" | "video" | "sticker" | "share" | "system"; created_at: string; mine: boolean; recalled: boolean; report_notice?:string|null; body: string;
  sticker?: { url: string; animated: boolean; title: string } | null; mentions?: { profile_id: string | null; name: string }[]; mention_all?: boolean;
  sender: { profile_id: string | null; name: string; avatar_url: string | null } | null;
  media: { url: string; kind: string; width: number | null; height: number | null; duration_ms: number | null } | null;
  share: ShareCard | null;
  pending?: "sending" | "failed"; client_id?: string;
  reactions?: Reaction[]; favorited?: boolean; forwarded?: boolean;
  reply?: { id: string; name: string; preview: string } | null;
  pat?: { from: string; to: string } | null;
  redpacket?: { id: string; greeting: string; mode: string; rain?: boolean } | null;
  cheers?: { count: number; mine: boolean } | null; points_awarded?: number;
  conv_id?: string; conv_title?: string;
}
interface UserHit { profile_id: string; name: string; login_name: string; avatar_url: string | null }

const EMOJI = "😀😁😂🤣😊😍🥰😘😎🤩🥳😏😌😴🤔🤫🙄😮😳🥺😭😤😡🤯😱🤗🙏👍👎👏🙌💪🤝👌✌️🤞🫶❤️🧡💛💚💙💜🖤💔💯🔥✨🎉🎂🌹🌸☀️🌙⭐❄️☃️🍺🍻🍜🍢🍦🍉🏀⚽🎮🎬📺🎧💤💢💦🐶🐱🐼🐷".match(/\p{Extended_Pictographic}(?:️)?/gu) ?? [];

const timeText = (s: string) => {
  const d = new Date(s);
  const now = new Date();
  const bj = (x: Date) => x.toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" });
  const hm = d.toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false });
  if (bj(d) === bj(now)) return hm;
  if (bj(d) === bj(new Date(now.getTime() - 86400000))) return `昨天 ${hm}`;
  return d.toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric" }) + (now.getTime() - d.getTime() > 7 * 86400000 ? "" : ` ${hm}`);
};
const randomId = () => Math.random().toString(36).slice(2, 12) + Date.now().toString(36);

async function uploadChatMedia(convId: string, kind: "image" | "voice" | "video", blob: Blob, headers: Record<string, string>) {
  const res = await fetch(`/api/v1/chat/conversations/${convId}/media?kind=${kind}`, {
    method: "PUT", credentials: "same-origin",
    headers: { "Content-Type": "application/octet-stream", [CSRF_HEADER]: "1", ...headers },
    // 视频直接以文件流上传（不读进内存）；图片、语音先读成内存再送（手机相册文件直接送偶尔会失败）
    body: kind === "video" ? blob : await blob.arrayBuffer(),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(j?.error?.code ?? "NETWORK_ERROR", j?.error?.message ?? `上传失败（HTTP ${res.status}）`, res.status);
  return j.data.id as string;
}

function ConvAvatar({ c, size = 48 }: { c: { kind: string; title: string; avatar_url: string | null }; size?: number }) {
  if (c.kind === "dm") return <Avatar name={c.title} src={c.avatar_url} size={size} />;
  return <span className={`chat-group-av ${c.kind}`} style={{ width: size, height: size }} aria-hidden="true">{c.kind === "official" ? "官" : c.title.slice(0, 1)}</span>;
}

// ── 消息列表页 /messages ─────────────────────────────────────────
export function MessagesPage() {
  const { me, loading } = useSession();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const tab = sp.get("tab") === "official" ? "official" : "chats";
  const [list, setList] = useState<ConvItem[] | null>(null);
  const [official, setOfficial] = useState<Array<{ id: string; title: string; announcement: string; member_count: number; joined: boolean }> | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sheet, setSheet] = useState<null | "dm" | "group" | "search" | "fav">(null);
  const [menu, setMenu] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await api<ConvItem[]>("GET", "/chat/conversations");
      setList(r.data);
      chatUnreadChanged(r.data.filter((c) => !c.muted).reduce((a, c) => a + c.unread, 0));
    } catch (e) { setErr(errorText(e)); }
  }, []);
  useEffect(() => {
    if (!me) return;
    void load();
    const t = window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, 15000);
    return () => window.clearInterval(t);
  }, [me, load]);
  useEffect(() => { if (me && tab === "official") api<NonNullable<typeof official>>("GET", "/chat/groups/official").then((r) => setOfficial(r.data)).catch((e) => setErr(errorText(e))); }, [me, tab]);
  if (loading) return <p className="muted">正在加载…</p>;
  if (!me) return <Navigate to="/login" replace state={{ from: "/messages" }} />;
  return (
    <div className="chat-home">
      <details><summary>聊天使用规范</summary><p>普通群和私信禁止裸照、色聊、性骚扰、诈骗、索取验证码和招募违法活动。所有区域禁止涉及未成年人的性内容、胁迫及未经同意传播私密内容。</p><p>长按消息可举报。举报后，聊天室可能显示举报人的昵称。管理员可撤回消息、禁言或移出成员。站长可为安全管理查阅私信和群聊记录，查阅会留痕。</p></details>
      <header className="chat-home-head">
        <h1>消息</h1>
        <button type="button" className="chat-tool" onClick={() => setSheet("search")} aria-label="搜索聊天记录" title="搜索聊天记录"><UiIcon name="search" size={20} /></button>
        <button type="button" className="chat-tool" onClick={() => setSheet("fav")} aria-label="我的收藏" title="我的收藏"><UiIcon name="star" size={20} /></button>
        <div className="chat-plus">
          <button type="button" className="btn small primary chat-plus-btn" onClick={() => setMenu((m) => !m)} aria-expanded={menu}><UiIcon name="plus" size={16} />发起</button>
          {menu && (
            <div className="chat-plus-menu" role="menu" onMouseLeave={() => setMenu(false)}>
              <button role="menuitem" onClick={() => { setMenu(false); setSheet("dm"); }}><UiIcon name="dm" />私信会员</button>
              <button role="menuitem" onClick={() => { setMenu(false); setSheet("group"); }}><UiIcon name="group" />发起群聊</button>
              <button role="menuitem" onClick={() => { setMenu(false); nav("/messages/join"); }}><UiIcon name="hash" />输入群号加入</button>
            </div>
          )}
        </div>
      </header>
      <div className="chat-tabs" role="tablist">
        <button role="tab" aria-selected={tab === "chats"} onClick={() => setSp({})}>聊天{list && list.some((c) => c.unread && !c.muted) ? <i className="dot" /> : null}</button>
        <button role="tab" aria-selected={tab === "official"} onClick={() => setSp({ tab: "official" })}>官方群</button>
        <Link to="/notifications" className="chat-tab-link">通知 ›</Link>
      </div>
      {err && <div className="alert error" role="alert">{err}</div>}
      {tab === "chats" ? (
        !list ? <p className="muted">正在加载…</p> : list.length === 0 ? (
          <div className="empty"><p>还没有聊天。去会员主页点「私信」，或者加入官方群和大家聊聊。</p><button className="btn primary" onClick={() => setSp({ tab: "official" })}>看看官方群</button></div>
        ) : (
          <ul className="chat-list">
            {list.map((c) => (
              <li key={c.id} className={c.pinned ? "pinned" : ""}>
                <Link to={`/messages/${c.id}`}>
                  <span className="chat-list-av"><ConvAvatar c={c} />{c.unread > 0 && <i className={`badge-count${c.muted ? " muted" : ""}`}>{c.muted ? "" : c.unread > 99 ? "99+" : c.unread}</i>}</span>
                  <span className="chat-list-main">
                    <span className="chat-list-top"><b className="ellipsis">{c.title}{c.kind !== "dm" && <small> ({c.member_count})</small>}</b><small>{timeText(c.last_message_at)}</small></span>
                    <span className="chat-list-sub"><span className="ellipsis">{c.mentioned && <em className="chat-at-me">[有人@我]</em>}{c.status === "dissolved" ? "群聊已解散" : c.last_preview || "\u00a0"}</span>{c.muted && <span className="chat-muted-ico" title="消息免打扰"><UiIcon name="mute" size={14} label="消息免打扰" /></span>}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )
      ) : (
        !official ? <p className="muted">正在加载…</p> : official.length === 0 ? <div className="empty"><p>还没有官方群。</p></div> : (
          <ul className="chat-list official">
            {official.map((g) => (
              <li key={g.id}>
                <div className="chat-official-row">
                  <ConvAvatar c={{ kind: "official", title: g.title, avatar_url: null }} />
                  <span className="chat-list-main"><b>{g.title} <small className="muted">{g.member_count} 人</small></b><small className="muted ellipsis">{g.announcement || "官方群"}</small></span>
                  {g.joined ? <Link className="btn small" to={`/messages/${g.id}`}>进入</Link> : (
                    <button className="btn small primary" onClick={async () => { try { const r = await api<{ pending?: boolean; message?: string }>("POST", `/chat/conversations/${g.id}/join`); if (r.data.pending) setErr(r.data.message ?? "已送出入群申请"); else nav(`/messages/${g.id}`); } catch (e) { setErr(errorText(e)); } }}>加入</button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )
      )}
      {sheet === "search" && <SearchSheet onClose={() => setSheet(null)} />}
      {sheet === "fav" && <FavoritesSheet onClose={() => setSheet(null)} />}
      {(sheet === "dm" || sheet === "group") && <PickUsersSheet mode={sheet} onClose={() => setSheet(null)} onDone={(id) => { setSheet(null); nav(`/messages/${id}`); }} />}
    </div>
  );
}

// ── 找人：发起私信 / 建群 / 邀请入群 ──────────────────────────────
function PickUsersSheet({ mode, convId, exclude = [], onClose, onDone }: { mode: "dm" | "group" | "invite"; convId?: string; exclude?: string[]; onClose: () => void; onDone: (id: string) => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<UserHit[]>([]);
  const [picked, setPicked] = useState<UserHit[]>([]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const k = q.trim();
    if (!k) { setHits([]); return; }
    const t = window.setTimeout(() => { api<UserHit[]>("GET", `/chat/users?q=${encodeURIComponent(k)}`).then((r) => setHits(r.data.filter((u) => !exclude.includes(u.profile_id)))).catch((e) => setErr(errorText(e))); }, 280);
    return () => window.clearTimeout(t);
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = (u: UserHit) => setPicked((p) => (p.some((x) => x.profile_id === u.profile_id) ? p.filter((x) => x.profile_id !== u.profile_id) : p.length >= 49 ? p : [...p, u]));
  async function go(u?: UserHit) {
    setBusy(true); setErr(null);
    try {
      if (mode === "dm" && u) onDone((await api<{ id: string }>("POST", "/chat/dm", { to: u.profile_id })).data.id);
      else if (mode === "group") onDone((await api<{ id: string }>("POST", "/chat/groups", { title: title.trim() || picked.slice(0, 3).map((x) => x.name).join("、").slice(0, 30), members: picked.map((x) => x.profile_id) })).data.id);
      else if (mode === "invite" && convId) { await api("POST", `/chat/conversations/${convId}/members`, { members: picked.map((x) => x.profile_id) }); onDone(convId); }
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  }
  return <Sheet title={mode === "dm" ? "私信会员" : mode === "group" ? "发起群聊" : "邀请入群"} onClose={onClose}>
    {mode === "group" && <input className="chat-input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={30} placeholder="群名称（选填）" aria-label="群名称" />}
    <input className="chat-input" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索昵称或登录名" aria-label="搜索会员" />
    {picked.length > 0 && <div className="chat-picked">{picked.map((u) => <button key={u.profile_id} type="button" onClick={() => toggle(u)}>{u.name} ×</button>)}</div>}
    {err && <div className="alert error">{err}</div>}
    <ul className="chat-pick-list">
      {hits.map((u) => {
        const on = picked.some((x) => x.profile_id === u.profile_id);
        return (
          <li key={u.profile_id}>
            <button type="button" disabled={busy} onClick={() => (mode === "dm" ? void go(u) : toggle(u))} aria-pressed={mode === "dm" ? undefined : on}>
              <Avatar name={u.name} src={u.avatar_url} size={36} /><span className="chat-list-main"><b>{u.name}</b><small className="muted">@{u.login_name}</small></span>
              {mode !== "dm" && <i className={`chat-check${on ? " on" : ""}`} aria-hidden="true">{on ? "✓" : ""}</i>}
            </button>
          </li>
        );
      })}
      {q.trim() && hits.length === 0 && <li className="muted" style={{ padding: 12 }}>没有找到会员</li>}
    </ul>
    {mode !== "dm" && <button className="btn primary" disabled={busy || picked.length === 0} onClick={() => void go()}>{busy ? "处理中…" : mode === "group" ? `建群（${picked.length + 1} 人）` : `邀请 ${picked.length} 人`}</button>}
  </Sheet>;
}

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return createPortal(
    <div className="chat-sheet-back" onClick={onClose}>
      <div className="chat-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="chat-sheet-head"><b>{title}</b><button type="button" onClick={onClose} aria-label="关闭">×</button></div>
        <div className="chat-sheet-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

// ── 聊天页 /messages/:id ─────────────────────────────────────────
export function ChatPage() {
  const { id = "" } = useParams();
  return <Conversation key={id} id={id}/>;
}
function Conversation({id}:{id:string}) {
  const { me, loading } = useSession();
  const nav = useNavigate();
  const [d, setD] = useState<ConvDetail | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState(false);
  const [typing, setTyping] = useState<string | null>(null);
  const [viewer, setViewer] = useState<{ images: { url: string; width: number | null; height: number | null }[]; start: number } | null>(null);
  const [menuFor, setMenuFor] = useState<Msg | null>(null);
  const [wsOpen, setWsOpen] = useState(false);
  const [replyTo, setReplyTo] = useState<Msg | null>(null);
  const [peerRead, setPeerRead] = useState(0);
  const [online, setOnline] = useState<string[]>([]);
  const [shake, setShake] = useState(false);
  const [search, setSearch] = useState(false);
  const [forwardOf, setForwardOf] = useState<Msg | null>(null);
  const [rpOpen, setRpOpen] = useState<string | null>(null);
  const [rain,setRain] = useState<string|null>(null);
  useEffect(() => { if (!rain) return; const timer = window.setTimeout(() => setRain(null),5000); return () => clearTimeout(timer); }, [rain]);
  const [rpSend, setRpSend] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [heat, setHeat] = useState<{ count: number; threshold: number } | null>(null);
  const [showcase, setShowcase] = useState(false);
  const toastAt = useRef(0);
  const showToast = (s: string) => { const k = Date.now(); toastAt.current = k; setToast(s); window.setTimeout(() => { if (toastAt.current === k) setToast(null); }, 1800); };
  const listRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const lastSeq = useRef(0);
  const readSeq = useRef(0);
  const wsRef = useRef<WebSocket | null>(null);

  const loadDetail = useCallback(async () => {
    try { setD((await api<ConvDetail>("GET", `/chat/conversations/${id}`)).data); } catch (e) { setErr(errorText(e)); }
  }, [id]);

  const merge = useCallback((incoming: Msg[]) => {
    setMsgs((cur) => {
      const tail=cur.at(-1);
      if(incoming.length===1 && !incoming[0]!.pending && (!tail || (!tail.pending && incoming[0]!.seq>tail.seq))){
        lastSeq.current=Math.max(lastSeq.current,incoming[0]!.seq);
        return [...cur,incoming[0]!];
      }
      const map = new Map(cur.map((m) => [m.id, m]));
      for (const m of incoming) map.set(m.id, { ...map.get(m.id), ...m, pending: undefined });
      const arr = [...map.values()].sort((a, b) => (a.pending ? 1e12 : a.seq) - (b.pending ? 1e12 : b.seq));
      for (const message of incoming) lastSeq.current = Math.max(lastSeq.current, message.seq);
      return arr;
    });
  }, []);

  // 初次加载
  useEffect(() => {
    if (!me || !id) return;
    setD(null); setMsgs([]); setErr(null); lastSeq.current = 0; readSeq.current = 0; atBottom.current = true;
    void loadDetail();
    setReplyTo(null); setPeerRead(0); setHeat(null);
    api<{ count: number; threshold: number } | null>("GET", `/chat/conversations/${id}/heat`).then((r) => setHeat(r.data)).catch(() => undefined);
    api<{ messages: Msg[]; has_more: boolean; peer_read_seq: number | null }>("GET", `/chat/conversations/${id}/messages?limit=40`).then((r) => { merge(r.data.messages); setHasMore(r.data.has_more); setPeerRead(r.data.peer_read_seq ?? 0); }).catch((e) => setErr(errorText(e)));
  }, [me, id, loadDetail, merge]);

  // 在线状态：每 30 秒问一次谁连着这个会话
  useEffect(() => {
    if (!me || !id) return;
    const go = () => { if (document.visibilityState === "visible") api<{ online: string[] }>("GET", `/chat/conversations/${id}/online`).then((r) => setOnline(r.data.online)).catch(() => undefined); };
    go();
    const t = window.setInterval(go, 30000);
    return () => window.clearInterval(t);
  }, [me, id, wsOpen]);

  const refreshOne = useCallback(async (mid: string) => {
    const seq = msgsRef.current.find((m) => m.id === mid)?.seq;
    if (!seq) return;
    try { const r = await api<{ messages: Msg[] }>("GET", `/chat/conversations/${id}/messages?after=${seq - 1}&limit=1`); merge(r.data.messages); } catch { /* */ }
  }, [id, merge]);
  const msgsRef = useRef<Msg[]>([]);
  msgsRef.current = msgs;
  const jumpTo = (mid: string) => {
    const el = document.getElementById(`m-${mid}`);
    if (!el) { setErr("这条消息太早了，往上翻页才能看到"); return; }
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setFlash(mid); window.setTimeout(() => setFlash(null), 1600);
  };

  // 实时连接（断线自动重连）；连不上时用轮询补
  useEffect(() => {
    if (!me || !id) return;
    let stop = false;
    let retry = 0;
    let ping: number | null = null;
    const connect = () => {
      if (stop) return;
      const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/v1/chat/conversations/${id}/ws`);
      wsRef.current = ws;
      ws.onopen = () => { retry = 0; setWsOpen(true); void pull(); ping = window.setInterval(() => { try { ws.send('{"t":"ping"}'); } catch { /* */ } }, 30000); };
      ws.onmessage = (ev) => {
        let e: { t: string; report_notice?:string; message?: Msg & { sender_uid?: string }; id?: string; name?: string; uid?: string; seq?: number; to?: string } = { t: "" };
        try { e = JSON.parse(String(ev.data)); } catch { return; }
        if (e.t === "msg" && e.message) {
          const mine = e.message.sender?.profile_id === me.identity?.id;
          merge([{ ...e.message, mine }]);
          if (!mine) setTyping(null);
        } else if (e.t === "recall" && e.id) setMsgs((cur) => cur.map((m) => (m.id === e.id ? { ...m, recalled: true, report_notice:e.report_notice, body: "", media: null, share: null } : m)));
        else if (e.t === "members" || e.t === "conv") void loadDetail();
        else if (e.t === "reactions" && e.id) void refreshOne(e.id);
        else if (e.t === "cheer" && e.id) { const mid = e.id, n = (e as { count?: number }).count ?? 0; setMsgs((cur) => cur.map((m) => (m.id === mid ? { ...m, cheers: { count: n, mine: m.cheers?.mine ?? false } } : m))); }
        else if (e.t === "heat") { const h = e as { count?: number; threshold?: number; rain?: string }; if (h.rain) { setRain(h.rain); setHeat((x) => (x ? { ...x, count: 0 } : x)); } else setHeat({ count: h.count ?? 0, threshold: h.threshold ?? 0 }); }
        else if (e.t === "combo") showToast("贴图连击！");
        else if (e.t === "read" && e.uid && e.uid !== me.user_id && typeof e.seq === "number") { const s = e.seq; setPeerRead((p) => Math.max(p, s)); }
        else if (e.t === "pat" && e.to && e.to === me.identity?.id) { setShake(true); navigator.vibrate?.(200); window.setTimeout(() => setShake(false), 700); }
        else if (e.t === "typing" && e.name) { setTyping(e.name); window.setTimeout(() => setTyping((t) => (t === e.name ? null : t)), 4000); }
      };
      ws.onclose = (ev) => {
        setWsOpen(false);
        if (ping) window.clearInterval(ping);
        if (ev.code === 4003) { setErr("你已不在这个群聊中"); return; }
        if (!stop) window.setTimeout(connect, Math.min(30000, 1000 * 2 ** retry++));
      };
    };
    let pulling = false;
    const pull = async () => {
      if (stop || pulling) return;
      pulling = true;
      try {
        const r = await api<{ messages: Msg[] }>("GET", `/chat/conversations/${id}/messages?after=${lastSeq.current}&limit=80`);
        if (!stop && r.data.messages.length) merge(r.data.messages);
      } catch { /* 下次再拉 */ } finally { pulling = false; }
    };
    connect();
    const poll = window.setInterval(() => { if (document.visibilityState === "visible" && (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN)) void pull(); }, 4000);
    const safety = window.setInterval(() => { if (document.visibilityState === "visible") void pull(); }, 30000);
    const onVis = () => { if (document.visibilityState === "visible") void pull(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { stop = true; window.clearInterval(poll); window.clearInterval(safety); document.removeEventListener("visibilitychange", onVis); if (ping) window.clearInterval(ping); wsRef.current?.close(); wsRef.current = null; };
  }, [me, id, merge, loadDetail, refreshOne]);

  // 新消息到达：在底部时自动滚到底，并标为已读
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (atBottom.current) el.scrollTop = el.scrollHeight;
    const top = msgs.filter((m) => !m.pending).at(-1)?.seq ?? 0;
    if (atBottom.current && top > readSeq.current && document.visibilityState === "visible") {
      readSeq.current = top;
      void api("POST", `/chat/conversations/${id}/read`, { seq: top }).then(() => chatUnreadChanged()).catch(() => undefined);
    }
  }, [msgs, id]);

  const loadOlder = async () => {
    const first = msgs.find((m) => !m.pending)?.seq;
    if (!first || !hasMore) return;
    const el = listRef.current;
    const h = el?.scrollHeight ?? 0;
    const r = await api<{ messages: Msg[]; has_more: boolean }>("GET", `/chat/conversations/${id}/messages?before=${first}&limit=40`);
    atBottom.current = false;
    merge(r.data.messages);
    setHasMore(r.data.has_more);
    requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - h; });
  };

  async function send(body: SendBody & { share?: { type: string; id: string } }, local?: Partial<Msg>) {
    const client_id = randomId();
    const rt = replyTo && !replyTo.pending ? replyTo : null;
    setReplyTo(null);
    const temp: Msg = { id: `tmp-${client_id}`, seq: 0, kind: body.kind, created_at: new Date().toISOString(), mine: true, recalled: false, body: body.body ?? "", sender: null, media: null, share: null, pending: "sending", client_id,
      reply: rt ? { id: rt.id, name: rt.sender?.name ?? "", preview: previewText(rt) } : null, ...local };
    atBottom.current = true;
    setMsgs((cur) => [...cur, temp]);
    try {
      const r = await api<Msg>("POST", `/chat/conversations/${id}/messages`, { ...body, client_id, ...(rt ? { reply_to: rt.id } : {}) });
      setMsgs((cur) => cur.filter((m) => m.id !== temp.id));
      merge([r.data]);
      if (r.data.points_awarded) showToast(`+${r.data.points_awarded} 积分`);
    } catch (e) {
      setMsgs((cur) => cur.map((m) => (m.id === temp.id ? { ...m, pending: "failed" } : m)));
      setErr(errorText(e));
    }
  }

  async function react(m: Msg, emoji: string, on: boolean) {
    if (m.pending) return;
    try {
      const r = await api<{ reactions: Reaction[] }>(on ? "PUT" : "DELETE", `/chat/messages/${m.id}/reactions/${emoji}`);
      setMsgs((cur) => cur.map((x) => (x.id === m.id ? { ...x, reactions: r.data.reactions } : x)));
    } catch (e) { setErr(errorText(e)); }
  }

  async function cheer(m: Msg) {
    try {
      const r = await api<{ count: number; got: number; already: boolean }>("POST", `/chat/messages/${m.id}/cheer`);
      setMsgs((cur) => cur.map((x) => (x.id === m.id ? { ...x, cheers: { count: r.data.count, mine: true } } : x)));
      showToast(r.data.already ? "已经沾过啦" : r.data.got ? `沾到欧气 +${r.data.got} 积分` : "沾到欧气啦");
    } catch (e) { setErr(errorText(e)); }
  }

  if (loading) return <p className="muted">正在加载…</p>;
  if (!me) return <Navigate to="/login" replace state={{ from: `/messages/${id}` }} />;
  const images = msgs.filter((m) => m.kind === "image" && m.media && !m.recalled).map((m) => ({ id: m.id, url: m.media!.url, width: m.media!.width, height: m.media!.height }));
  const myMuted = !!d?.my_muted_until && new Date(d.my_muted_until).getTime() > Date.now();
  const canSend = !!d && d.status === "active" && !(d.mute_all && d.me.role === "member" && !d.me.can_manage) && !(d.peer?.blocked_me) && !(d.peer?.blocked_by_me) && !myMuted;
  const blockedText = !d ? "" : d.status !== "active" ? "群聊已解散" : d.peer?.blocked_by_me ? "你已拉黑对方" : d.peer?.blocked_me ? "对方已拒收你的消息" : d.mute_all ? "全员禁言中" : myMuted ? `你在本群被禁言到 ${timeText(d.my_muted_until!)}` : "";
  const otherOnline = online.filter((p) => p !== me.identity?.id);
  const statusText = typing ? `${d?.kind === "dm" ? "对方" : typing}正在输入…` : !wsOpen ? "连接中…" : d?.kind === "dm" ? (otherOnline.length ? "在线" : "") : otherOnline.length ? `${otherOnline.length + 1} 人在线` : d?.kind === "official" ? "官方群" : "";
  const lastMine = d?.kind === "dm" ? [...msgs].reverse().find((m) => m.mine && !m.pending && !m.recalled && m.kind !== "system") : undefined;
  const pat = (pid: string | null | undefined) => { if (pid) void api("POST", `/chat/conversations/${id}/pat`, { to: pid }).catch((e) => setErr(errorText(e))); };
  let lastTime = 0;
  return (
    <div className={`chat-page${shake ? " chat-shake" : ""}`}>
      <header className="chat-head">
        <button type="button" className="chat-back" onClick={() => (window.history.length > 1 ? nav(-1) : nav("/messages"))} aria-label="返回"><UiIcon name="back" size={22} /></button>
        <div className="chat-head-title">
          <b className="ellipsis">{d?.title ?? "…"}{d && d.kind !== "dm" && <small> ({d.member_count})</small>}</b>
          <small className={statusText === "在线" ? "chat-online" : ""}>{statusText}</small>
        </div>
        <button type="button" className="chat-more" onClick={() => setSearch(true)} aria-label="查找聊天记录"><UiIcon name="search" size={20} /></button>
        <button type="button" className="chat-more" onClick={() => setInfo(true)} aria-label="聊天信息"><UiIcon name="more" size={22} />{!!d?.pending_requests && <i className="dot" />}</button>
      </header>
      {d?.announcement && d.kind !== "dm" && <div className="chat-notice" title={d.announcement}><UiIcon name="notice" size={16} />{d.announcement}</div>}
      {d?.pinned_message && (
        <div className="chat-pinned">
          <button type="button" className="chat-pinned-main" onClick={() => jumpTo(d.pinned_message!.id)}><UiIcon name="pin" size={15} /><span className="ellipsis"><b>{d.pinned_message.sender?.name ?? ""}：</b>{previewText(d.pinned_message)}</span></button>
          {(d.kind === "dm" || d.me.can_manage) && <button type="button" className="chat-pinned-x" aria-label="取消置顶" onClick={() => void api("POST", `/chat/conversations/${id}/pin-message`, { message_id: null }).then(loadDetail).catch((e) => setErr(errorText(e)))}><UiIcon name="close" size={14} /></button>}
        </div>
      )}
      {heat && heat.threshold > 0 && (
        <div className="chat-heat" title="官方群热度：满格自动下积分雨，最近 15 分钟有发言的人才能抢">
          <span>热度</span><i><b style={{ width: `${Math.min(100, (heat.count / heat.threshold) * 100)}%` }} /></i><small>{Math.min(heat.count, heat.threshold)}/{heat.threshold}</small>
        </div>
      )}
      {toast && <div className="chat-toast" role="status">{toast}</div>}
      <div className="chat-scroll" ref={listRef} onScroll={(e) => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; if (el.scrollTop < 60 && hasMore) void loadOlder(); }}>
        {hasMore && <button className="chat-older" onClick={() => void loadOlder()}>查看更早的消息</button>}
        {msgs.map((m) => {
          const t = new Date(m.created_at).getTime();
          const showTime = t - lastTime > 5 * 60_000;
          lastTime = t;
          return (
            <div key={m.id} id={`m-${m.id}`} className={flash === m.id ? "chat-flash" : undefined}>
              {showTime && <div className="chat-time">{timeText(m.created_at)}</div>}
              <Bubble m={m} group={d?.kind !== "dm"} myPid={me.identity?.id ?? ""} myName={me.identity?.display_name ?? ""} onImage={() => setViewer({ images, start: Math.max(0, images.findIndex((x) => x.id === m.id)) })} onMenu={() => setMenuFor(m)}
                onRetry={() => { setMsgs((cur) => cur.filter((x) => x.id !== m.id)); void send({ kind: m.kind, body: m.body }); }}
                onCheer={() => void cheer(m)} onReact={(emoji, on) => void react(m, emoji, on)} onJump={jumpTo} onPat={() => pat(m.sender?.profile_id)} onRedpacket={(rid) => setRpOpen(rid)}
                readLabel={lastMine?.id === m.id ? (peerRead >= m.seq ? "已读" : "未读") : undefined} />
            </div>
          );
        })}
        {err && <div className="chat-err" role="alert" onClick={() => setErr(null)}>{err}</div>}
      </div>
      {canSend && replyTo && (
        <div className="chat-reply-bar">
          <UiIcon name="reply" size={16} />
          <span className="ellipsis">回复 <b>{replyTo.mine ? "自己" : replyTo.sender?.name}</b>：{previewText(replyTo)}</span>
          <button type="button" onClick={() => setReplyTo(null)} aria-label="取消回复"><UiIcon name="close" size={14} /></button>
        </div>
      )}
      {canSend ? <Composer convId={id} members={d!.kind === "dm" ? [] : d!.members} canAtAll={!!d?.me.can_manage} onSend={send} onTyping={() => { try { wsRef.current?.send('{"t":"typing"}'); } catch { /* */ } }} onError={setErr} onRedpacket={() => setRpSend(true)} onShowcase={() => setShowcase(true)} />
        : <div className="chat-composer disabled">{blockedText || "正在加载…"}</div>}
      {info && d && <InfoDrawer d={d} onClose={() => setInfo(false)} onChanged={loadDetail} onLeft={() => nav("/messages")} onPat={pat} onSearch={() => { setInfo(false); setSearch(true); }} onOpenImage={(imgs, start) => setViewer({ images: imgs, start })} />}
      {viewer && <PhotoViewer images={viewer.images} start={viewer.start} onClose={() => setViewer(null)} />}
      {menuFor && <MsgMenu m={menuFor} canAdminRecall={!!d?.me.can_manage} canPin={d?.kind === "dm" || !!d?.me.can_manage} convId={id} onClose={() => setMenuFor(null)}
        onRecalled={(mid) => setMsgs((cur) => cur.map((x) => (x.id === mid ? { ...x, recalled: true, body: "", media: null, share: null } : x)))} onError={setErr}
        onReply={() => setReplyTo(menuFor)} onForward={() => setForwardOf(menuFor)} onReact={(emoji) => void react(menuFor, emoji, !(menuFor.reactions ?? []).some((r) => r.emoji === emoji && r.mine))}
        onHidden={(mid) => setMsgs((cur) => cur.filter((x) => x.id !== mid))} onFav={(mid, on) => setMsgs((cur) => cur.map((x) => (x.id === mid ? { ...x, favorited: on } : x)))} onPinned={() => void loadDetail()} />}
      {search && <SearchSheet convId={id} onClose={() => setSearch(false)} onPick={(mid) => { setSearch(false); jumpTo(mid); }} />}
      {forwardOf && <ForwardSheet m={forwardOf} onClose={() => setForwardOf(null)} onError={setErr} />}
      {rpSend && d && <RedpacketSendSheet convId={id} dm={d.kind === "dm"} memberCount={d.member_count} onClose={() => setRpSend(false)} onError={setErr} />}
      {rain && <div className="packet-rain" key={rain}>
        {Array.from({length:18},(_,i)=><i key={i} aria-hidden="true" style={{left:(i*37%100)+"%",animationDelay:(i%7)*0.18+"s"}}>🧧</i>)}
        <div><button className="btn primary" onClick={()=>{setRpOpen(rain);setRain(null);}}>领取积分雨</button> <button className="btn" onClick={()=>setRain(null)}>关闭</button></div>
      </div>}
      {rpOpen && <RedpacketOpenSheet id={rpOpen} onClose={() => setRpOpen(null)} />}
      {showcase && <ShowcaseSheet onClose={() => setShowcase(false)} onPick={(copyId) => { setShowcase(false); void send({ kind: "share", share: { type: "card", id: copyId } } as SendBody & { share: { type: string; id: string } }); }} />}
    </div>
  );
}

/** 文字里的 @名字 高亮（@ 到我的再加重） */
function MentionedText({ text, names, myName }: { text: string; names: string[]; myName: string }) {
  const list = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = list.length ? text.split(new RegExp(`(@(?:${list.map(esc).join("|")}))`, "g")) : [text];
  return <>{parts.map((p, i) => (p.startsWith("@") && list.includes(p.slice(1)) ? <b key={i} className={`chat-at${p.slice(1) === myName || p === "@所有人" ? " me" : ""}`}>{p}</b> : <LinkifiedText key={i} text={p} />))}</>;
}

const URL_RE = /(https?:\/\/[^\s<>"'，。！？、；：（）【】「」]+)/gi;
/** 把文字里的网址变成可点的超链接：本站网址站内跳转，外站新分页打开 */
export function LinkifiedText({ text }: { text: string }) {
  const parts = text.split(URL_RE);
  if (parts.length === 1) return <>{text}</>;
  return <>{parts.map((p, i) => {
    if (i % 2 === 0) return p;
    const url = p.replace(/[.,!?)\]]+$/, "");
    const tail = p.slice(url.length);
    let inner: string | null = null;
    try { const u = new URL(url); if (u.origin === window.location.origin) inner = u.pathname + u.search + u.hash; } catch { /* 非法网址照常显示 */ }
    const stop = (e: SyntheticEvent) => e.stopPropagation();
    const a = inner
      ? <Link className="chat-link" to={inner} onClick={stop} onTouchStart={stop}>{url}</Link>
      : <a className="chat-link" href={url} target="_blank" rel="noopener noreferrer nofollow" onClick={stop} onTouchStart={stop}>{url}</a>;
    return <span key={i}>{a}{tail}</span>;
  })}</>;
}

function previewText(m: Msg) {
  if (m.recalled) return "[已撤回]";
  if (m.redpacket) return `[积分红包] ${m.redpacket.greeting}`;
  return ({ image: "[图片]", voice: "[语音]", video: "[视频]", sticker: "[表情]" } as Record<string, string>)[m.kind]
    ?? (m.kind === "share" ? `[分享] ${m.share?.title ?? ""}` : m.body.replace(/\s+/g, " ").slice(0, 50));
}

interface BubbleProps {
  m: Msg; group: boolean; myPid: string; myName: string; onImage: () => void; onMenu: () => void; onRetry: () => void;
  onReact?: (emoji: string, on: boolean) => void; onCheer?: () => void; onJump?: (id: string) => void; onPat?: () => void; onRedpacket?: (id: string) => void; readLabel?: string;
}
function Bubble({ m, group, myPid, myName, onImage, onMenu, onRetry, onReact, onCheer, onJump, onPat, onRedpacket, readLabel }: BubbleProps) {
  const press = useRef<number | null>(null);
  const lastTap = useRef(0);
  if (m.kind === "system") return <div className={`chat-system${m.pat ? " pat" : ""}`}>{m.pat && <UiIcon name="hand" size={14} />}{m.body}</div>;
  if(m.recalled && m.report_notice)return <div className="chat-system">消息因{m.report_notice}举报已移除</div>;
  if (m.recalled) return <div className="chat-system">{m.mine ? "你" : `“${m.sender?.name ?? "对方"}”`}撤回了一条消息</div>;
  const longPress = {
    onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); onMenu(); },
    onTouchStart: () => { press.current = window.setTimeout(onMenu, 520); },
    onTouchEnd: () => { if (press.current) window.clearTimeout(press.current); },
    onTouchMove: () => { if (press.current) window.clearTimeout(press.current); },
  };
  let content: React.ReactNode;
  if (m.redpacket) content = (
    <button type="button" className="chat-rp" onClick={() => onRedpacket?.(m.redpacket!.id)}>
      <span className="chat-rp-ico"><UiIcon name="redpacket" size={30} /></span>
      <span><b>{m.redpacket.greeting}</b><small>{m.redpacket.rain ? "最近 15 分钟有发言才能抢" : m.redpacket.mode === "lucky" ? "拼手气红包" : "普通红包"} · 点击领取</small></span>
      <em>{m.redpacket.rain ? "积分雨" : "积分红包"}</em>
    </button>
  );
  else if (m.kind === "image" && m.media) {
    const w = m.media.width ?? 200, h = m.media.height ?? 200;
    const scale = Math.min(1, 220 / w, 260 / h);
    content = <button type="button" className="chat-img" onClick={onImage} style={{ width: Math.max(80, w * scale), aspectRatio: `${w} / ${h}` }}>{m.mine?<img src={m.media.url} alt="图片" loading="lazy" />:"点击查看对方发来的图片"}</button>;
  } else if (m.kind === "voice" && m.media) content = <VoicePlayer url={m.media.url} ms={m.media.duration_ms ?? 0} mine={m.mine} />;
  else if (m.kind === "video" && m.media) {
    const w = m.media.width ?? 9, h = m.media.height ?? 16;
    content = <details><summary>查看视频</summary><video className="chat-video" src={m.media.url} controls playsInline preload="none" style={{ aspectRatio: `${w} / ${h}` }} /></details>;
  } else if (m.kind === "sticker" && m.sticker) content = <img className="chat-sticker" src={m.sticker.url} alt={m.sticker.title ? `表情：${m.sticker.title}` : "表情"} loading="lazy" />;
  else if (m.kind === "share" && m.share?.type === "card") content = (
    <div className={`chat-card r-${(m.share.rarity ?? "").toLowerCase()}`}>
      {m.share.cover && <img src={m.share.cover} alt={m.share.title} loading="lazy" />}
      <span className="chat-card-info"><em>{m.share.rarity}</em><b>{m.share.title}</b><small>{m.share.label}</small></span>
      {!m.pending && (m.mine
        ? <small className="chat-card-cheers">{m.cheers?.count ? `${m.cheers.count} 人沾了欧气` : "等大家来沾欧气"}</small>
        : <button type="button" className={`chat-card-cheer${m.cheers?.mine ? " on" : ""}`} disabled={!!m.cheers?.mine} onClick={onCheer}>{m.cheers?.mine ? "已沾欧气" : "沾欧气"}{m.cheers?.count ? ` · ${m.cheers.count}` : ""}</button>)}
    </div>
  );
  else if (m.kind === "share" && m.share) content = (
    <Link className="chat-share" to={m.share.url}>
      {m.share.cover ? <img src={m.share.cover} alt="" loading="lazy" /> : <span className="chat-share-ph">{m.share.label.slice(0, 2)}</span>}
      <span><b>{m.share.title}</b><small>{m.share.label}</small></span>
      {m.body && <em>{m.body}</em>}
    </Link>
  );
  else if (m.pending && (m.kind === "image" || m.kind === "voice" || m.kind === "video" || m.kind === "sticker")) content = <span className="chat-text">{{ image: "[图片]", voice: "[语音]", video: "[视频]", sticker: "[表情]" }[m.kind]} 发送中…</span>;
  else content = <span className="chat-text"><MentionedText text={m.body} names={[...(m.mentions ?? []).map((x) => x.name), ...(m.mention_all ? ["所有人"] : [])]} myName={myName} /></span>;
  const atMe = !m.mine && (!!m.mention_all || (m.mentions ?? []).some((x) => x.profile_id && x.profile_id === myPid));
  // 双击头像 = 拍一拍（微信）；单击仍进主页
  const avTap = (e: React.MouseEvent) => {
    const now = Date.now();
    if (now - lastTap.current < 350) { e.preventDefault(); lastTap.current = 0; onPat?.(); return; }
    lastTap.current = now;
    e.preventDefault();
    const href = m.sender?.profile_id ? `/u/${m.sender.profile_id}` : null;
    window.setTimeout(() => { if (lastTap.current === now && href) window.location.assign(href); }, 360);
  };
  const rx = m.reactions ?? [];
  return (
    <div className={`chat-row${m.mine ? " mine" : ""}`}>
      {/* 没有发送人的消息（新作品提醒、积分雨等）由官方发出：用登录页那张两人比心照当头像 */}
      {!m.mine && (m.sender
        ? <a href={m.sender.profile_id ? `/u/${m.sender.profile_id}` : "#"} className="chat-row-av" onClick={avTap} title="双击拍一拍"><Avatar name={m.sender.name ?? "?"} src={m.sender.avatar_url ?? null} size={36} /></a>
        : <span className="chat-row-av"><Avatar name="WKKW 官方" src="/art/login-duo.webp" size={36} /></span>)}
      <div className="chat-row-main">
        {group && !m.mine && <small className="chat-sender">{m.sender ? m.sender.name : "WKKW 官方"}</small>}
        <div className={`chat-bubble k-${m.kind}${m.redpacket ? " k-rp" : ""}${atMe ? " at-me" : ""}`} {...longPress}>
          {m.forwarded && <small className="chat-fwd"><UiIcon name="forward" size={12} />转发</small>}
          {content}
        </div>
        {m.reply && <button type="button" className="chat-quote" onClick={() => onJump?.(m.reply!.id)}><b>{m.reply.name}：</b><span className="ellipsis">{m.reply.preview}</span></button>}
        {rx.length > 0 && (
          <div className="chat-rx">
            {rx.map((r) => <button key={r.emoji} type="button" className={r.mine ? "on" : ""} onClick={() => onReact?.(r.emoji, !r.mine)} aria-pressed={r.mine}>{REACTS[r.emoji] ?? r.emoji}<small>{r.count}</small></button>)}
          </div>
        )}
        {readLabel && <small className={`chat-read${readLabel === "已读" ? " on" : ""}`}>{readLabel}</small>}
      </div>
      {m.pending === "sending" && <span className="chat-pending" aria-label="发送中" />}
      {m.pending === "failed" && <button type="button" className="chat-failed" onClick={onRetry} aria-label="重新发送" title="发送失败，点一下重发">!</button>}
    </div>
  );
}

function VoicePlayer({ url, ms, mine }: { url: string; ms: number; mine: boolean }) {
  const [playing, setPlaying] = useState(false);
  const ref = useRef<HTMLAudioElement | null>(null);
  useEffect(() => () => { ref.current?.pause(); }, []);
  const sec = Math.max(1, Math.round(ms / 1000));
  return (
    <button type="button" className={`chat-voice${playing ? " on" : ""}`} style={{ width: Math.min(220, 70 + sec * 3) }} onClick={() => {
      if (!ref.current) { ref.current = new Audio(url); ref.current.onended = () => setPlaying(false); ref.current.onpause = () => setPlaying(false); }
      if (playing) ref.current.pause(); else { ref.current.currentTime = 0; void ref.current.play().then(() => setPlaying(true)).catch(() => setPlaying(false)); }
    }} aria-label={`语音 ${sec} 秒`}>
      {mine ? <><span>{sec}″</span><i className="wave" aria-hidden="true">)))</i></> : <><i className="wave" aria-hidden="true">(((</i><span>{sec}″</span></>}
    </button>
  );
}

function MsgMenu({ m, canAdminRecall, canPin, convId, onClose, onRecalled, onError, onReply, onForward, onReact, onHidden, onFav, onPinned }: {
  m: Msg; canAdminRecall: boolean; canPin: boolean; convId: string; onClose: () => void; onRecalled: (id: string) => void; onError: (s: string) => void;
  onReply: () => void; onForward: () => void; onReact: (emoji: string) => void; onHidden: (id: string) => void; onFav: (id: string, on: boolean) => void; onPinned: () => void;
}) {
  const [report, setReport] = useState(false);
  const canRecall = !m.pending && (canAdminRecall || (m.mine && Date.now() - new Date(m.created_at).getTime() < 120_000));
  const run = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { onError(errorText(e)); } onClose(); };
  return <Sheet title="消息" onClose={onClose}>
    {!report ? (
      <>
      {!m.pending && (
        <div className="chat-rx-pick" role="group" aria-label="表情回应">
          {Object.entries(REACTS).map(([k, e]) => <button key={k} type="button" className={(m.reactions ?? []).some((r) => r.emoji === k && r.mine) ? "on" : ""} onClick={() => { onReact(k); onClose(); }} aria-label={`回应 ${e}`}>{e}</button>)}
        </div>
      )}
      <div className="chat-actions chat-actions-grid">
        {!m.pending && <button onClick={() => { onReply(); onClose(); }}><UiIcon name="reply" size={20} />回复</button>}
        {m.kind === "text" && <button onClick={() => { void navigator.clipboard?.writeText(m.body); onClose(); }}><UiIcon name="copy" size={20} />复制</button>}
        {!m.pending && !m.redpacket && <button onClick={() => { onForward(); onClose(); }}><UiIcon name="forward" size={20} />转发</button>}
        {!m.pending && <button onClick={() => void run(async () => { const on = !m.favorited; await api(on ? "PUT" : "DELETE", `/chat/messages/${m.id}/favorite`); onFav(m.id, on); })}><UiIcon name="star" size={20} />{m.favorited ? "取消收藏" : "收藏"}</button>}
        {!m.pending && canPin && <button onClick={() => void run(async () => { await api("POST", `/chat/conversations/${convId}/pin-message`, { message_id: m.id }); onPinned(); })}><UiIcon name="pin" size={20} />置顶</button>}
        {!m.pending && <button onClick={() => { if (confirm("只从你这边删除这条消息？对方仍看得到。")) void run(async () => { await api("POST", `/chat/messages/${m.id}/hide`); onHidden(m.id); }); }}><UiIcon name="trash" size={20} />删除</button>}
      </div>
      <div className="chat-actions">
        {canRecall && <button onClick={async () => { try { await api("POST", `/chat/messages/${m.id}/recall`); onRecalled(m.id); } catch (e) { onError(errorText(e)); } onClose(); }}>撤回</button>}
        {!m.mine && !m.pending && <button className="danger" onClick={() => setReport(true)}>举报</button>}
        <button onClick={onClose}>取消</button>
      </div>
      </>
    ) : (
      <div className="chat-actions">
        {([["harassment", "骚扰辱骂"], ["spam", "广告刷屏"], ["porn", "色情低俗"], ["fraud", "诈骗"], ["other", "其他"]] as const).map(([k, label]) => (
          <button key={k} onClick={async () => { try { await api("POST", `/chat/messages/${m.id}/report`, { reason: k }); onError("已收到举报，工作人员会尽快处理"); } catch (e) { onError(errorText(e)); } onClose(); }}>{label}</button>
        ))}
      </div>
    )}
  </Sheet>;
}

// ── 输入框：文字、表情、贴图、@、图片、短视频、语音 ───────────────────
interface StickerPack { pack: string; title: string; stickers: { n: number; animated: boolean; url: string }[] }
type SendBody = { kind: Msg["kind"]; body?: string; media_id?: string; sticker?: { pack: string; n: number }; mentions?: string[] };
const VIDEO_MAX = 50 * 1024 * 1024;

function videoInfo(f: File): Promise<{ w: number; h: number; ms: number } | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(f);
    const v = document.createElement("video");
    const done = (x: { w: number; h: number; ms: number } | null) => { URL.revokeObjectURL(url); resolve(x); };
    const t = window.setTimeout(() => done(null), 8000);
    v.preload = "metadata"; v.muted = true;
    v.onloadedmetadata = () => { window.clearTimeout(t); done({ w: v.videoWidth, h: v.videoHeight, ms: Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : 0 }); };
    v.onerror = () => { window.clearTimeout(t); done(null); };
    v.src = url;
  });
}

function Composer({ convId, members, canAtAll, onSend, onTyping, onError, onRedpacket, onShowcase }: {
  convId: string; members: Member[]; canAtAll: boolean;
  onSend: (b: SendBody, local?: Partial<Msg>) => Promise<void>; onTyping: () => void; onError: (s: string) => void; onRedpacket: () => void; onShowcase: () => void;
}) {
  const [text, setText] = useState("");
  const [panel, setPanel] = useState<null | "emoji" | "sticker" | "more">(null);
  const [packs, setPacks] = useState<StickerPack[] | null>(null);
  const [packIdx, setPackIdx] = useState(0);
  const [rec, setRec] = useState<null | { started: number }>(null);
  const [recMs, setRecMs] = useState(0);
  const [atQuery, setAtQuery] = useState<string | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  const picked = useRef(new Map<string, string>()); // 名字 → 资料页 ID（"all" = 所有人）
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const vidRef = useRef<HTMLInputElement>(null);
  const recRef = useRef<{ mr: MediaRecorder; chunks: Blob[]; stream: MediaStream; cancel: boolean } | null>(null);
  const lastTyping = useRef(0);
  const group = members.length > 0;

  useLayoutEffect(() => { const ta = taRef.current; if (ta) { ta.style.height = "auto"; ta.style.height = `${Math.min(120, ta.scrollHeight)}px`; } }, [text]);
  useEffect(() => { if (!rec) return; const t = window.setInterval(() => { const ms = Date.now() - rec.started; setRecMs(ms); if (ms >= 60_000) stopRec(false); }, 200); return () => window.clearInterval(t); }, [rec]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (panel === "sticker" && !packs) api<StickerPack[]>("GET", "/chat/stickers").then((r) => setPacks(r.data)).catch((e) => { setPacks([]); onError(errorText(e)); }); }, [panel]); // eslint-disable-line react-hooks/exhaustive-deps

  // 输入 @ 时弹出成员名单
  const detectAt = (value: string, caret: number) => {
    if (!group) return;
    const m = /@([^\s@]{0,20})$/.exec(value.slice(0, caret));
    setAtQuery(m ? m[1]! : null);
  };
  const atList = atQuery === null ? [] : [
    ...(canAtAll && "所有人".includes(atQuery) ? [{ profile_id: "all", name: "所有人", login_name: "", avatar_url: null, role: "", me: false } as Member] : []),
    ...members.filter((x) => !x.me && x.profile_id && (x.name.toLowerCase().includes(atQuery.toLowerCase()) || x.login_name.toLowerCase().includes(atQuery.toLowerCase()))).slice(0, 8),
  ];
  const chooseAt = (x: Member) => {
    const ta = taRef.current;
    const caret = ta?.selectionStart ?? text.length;
    const before = text.slice(0, caret).replace(/@([^\s@]{0,20})$/, `@${x.name} `);
    const next = before + text.slice(caret);
    picked.current.set(x.name, x.profile_id!);
    setText(next); setAtQuery(null);
    requestAnimationFrame(() => { ta?.focus(); ta?.setSelectionRange(before.length, before.length); });
  };

  const submit = () => {
    const t = text.trim();
    if (!t) return;
    const mentions = [...picked.current].filter(([name]) => t.includes(`@${name}`)).map(([, pid]) => pid);
    picked.current.clear();
    setText(""); setAtQuery(null);
    void onSend({ kind: "text", body: t, ...(mentions.length ? { mentions } : {}) });
    taRef.current?.focus();
  };

  async function pickImages(files: FileList | null) {
    setPanel(null);
    for (const f of [...(files ?? [])].slice(0, 9)) {
      try {
        setUploading("图片");
        const p = await prepareImage(f);
        const mid = await uploadChatMedia(convId, "image", p.data, { "X-Width": String(p.width), "X-Height": String(p.height) });
        await onSend({ kind: "image", media_id: mid });
      } catch (e) { onError(errorText(e)); } finally { setUploading(null); }
    }
  }
  async function pickVideo(f: File | undefined) {
    setPanel(null);
    if (!f) return;
    if (f.size > VIDEO_MAX) { onError("视频不能超过 50 MB"); return; }
    const info = await videoInfo(f);
    if (!info) { onError("这个视频浏览器播放不了，请导出成 MP4 再发"); return; }
    if (info.ms > 60_500) { onError("视频最长 60 秒，请剪短后再发"); return; }
    try {
      setUploading("视频");
      const mid = await uploadChatMedia(convId, "video", f, { "X-Width": String(info.w), "X-Height": String(info.h), "X-Duration-Ms": String(Math.max(1, info.ms)) });
      await onSend({ kind: "video", media_id: mid });
    } catch (e) { onError(errorText(e)); } finally { setUploading(null); }
  }

  async function startRec() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") { onError("这个浏览器不支持录音，请换 Chrome、Safari 或微信内置浏览器"); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg"].find((t) => MediaRecorder.isTypeSupported(t));
      const mr = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined);
      const st = { mr, chunks: [] as Blob[], stream, cancel: false };
      mr.ondataavailable = (e) => { if (e.data.size) st.chunks.push(e.data); };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const ms = Date.now() - started;
        setRec(null); setRecMs(0);
        if (st.cancel) return;
        if (ms < 1000) { onError("说话时间太短"); return; }
        try {
          const blob = new Blob(st.chunks, { type: mr.mimeType || "audio/webm" });
          const mid = await uploadChatMedia(convId, "voice", blob, { "X-Duration-Ms": String(Math.min(60_000, ms)) });
          await onSend({ kind: "voice", media_id: mid });
        } catch (e) { onError(errorText(e)); }
      };
      const started = Date.now();
      recRef.current = st;
      mr.start(250);
      setRec({ started });
    } catch (e) {
      const name = (e as { name?: string })?.name;
      onError(name === "NotFoundError" || name === "OverconstrainedError" ? "没有找到麦克风，请检查手机或耳机的麦克风"
        : name === "NotReadableError" ? "麦克风正被其他 App 占用（例如通话、录音），关掉后再试"
        : "没有麦克风权限：点网址栏左边的锁头或「设置 › 网站设置 › 麦克风」，允许本站使用后再试");
    }
  }
  function stopRec(cancel: boolean) { const st = recRef.current; if (!st) return; st.cancel = cancel; recRef.current = null; try { st.mr.stop(); } catch { /* */ } }
  const toggle = (p: "emoji" | "sticker" | "more") => setPanel((cur) => (cur === p ? null : p));

  return (
    <div className="chat-composer-wrap">
      {atList.length > 0 && (
        <ul className="chat-at-pop" role="listbox" aria-label="选择要 @ 的人">
          {atList.map((x) => (
            <li key={x.profile_id}><button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => chooseAt(x)}>
              {x.profile_id === "all" ? <span className="chat-at-all"><UiIcon name="group" size={18} /></span> : <Avatar name={x.name} src={x.avatar_url} size={28} />}
              <span>{x.name}</span>{x.login_name && <small className="muted">@{x.login_name}</small>}
            </button></li>
          ))}
        </ul>
      )}
      {uploading && <div className="chat-uploading"><span className="chat-pending" />正在上传{uploading}…</div>}
      {rec ? (
        <div className="chat-composer recording">
          <button type="button" className="chat-tool" onClick={() => stopRec(true)} aria-label="取消录音"><UiIcon name="close" /></button>
          <span className="chat-rec"><i className="rec-dot" />正在录音 {Math.floor(recMs / 1000)}″ / 60″</span>
          <button type="button" className="btn small primary" onClick={() => stopRec(false)}>发送</button>
        </div>
      ) : (
        <div className="chat-composer">
          <button type="button" className="chat-tool" onClick={() => void startRec()} aria-label="录语音" title="语音"><UiIcon name="mic" size={22} /></button>
          <textarea ref={taRef} rows={1} value={text} maxLength={2000} placeholder={group ? "发消息，输入 @ 提到某人" : "发消息…"} aria-label="输入消息"
            onChange={(e) => { setText(e.target.value); detectAt(e.target.value, e.target.selectionStart ?? e.target.value.length); if (Date.now() - lastTyping.current > 3000) { lastTyping.current = Date.now(); onTyping(); } }}
            onKeyDown={(e) => {
              if (atList.length && (e.key === "Enter" || e.key === "Tab")) { e.preventDefault(); chooseAt(atList[0]!); return; }
              if (e.key === "Escape") setAtQuery(null);
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
            }}
            onFocus={() => setPanel(null)} />
          {group && <button type="button" className="chat-tool" onClick={() => { const ta = taRef.current; const pos = ta?.selectionStart ?? text.length; const next = text.slice(0, pos) + "@" + text.slice(pos); setText(next); setAtQuery(""); requestAnimationFrame(() => { ta?.focus(); ta?.setSelectionRange(pos + 1, pos + 1); }); }} aria-label="@ 提到某人" title="@ 提到某人"><UiIcon name="at" size={22} /></button>}
          <button type="button" className={`chat-tool${panel === "emoji" || panel === "sticker" ? " on" : ""}`} onClick={() => toggle(panel === "sticker" ? "sticker" : "emoji")} aria-label="表情与贴图" title="表情与贴图"><UiIcon name="smile" size={22} /></button>
          {text.trim() ? <button type="button" className="btn small primary chat-send" onClick={submit}>发送</button>
            : <button type="button" className={`chat-tool${panel === "more" ? " on" : ""}`} onClick={() => toggle("more")} aria-label="发图片或视频" title="图片 / 视频"><UiIcon name="plus" size={22} /></button>}
          <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => { void pickImages(e.target.files); e.target.value = ""; }} />
          <input ref={vidRef} type="file" accept="video/mp4,video/webm,video/*" hidden onChange={(e) => { void pickVideo(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
      )}
      {(panel === "emoji" || panel === "sticker") && !rec && (
        <div className="chat-panel">
          <div className="chat-panel-tabs" role="tablist">
            <button role="tab" aria-selected={panel === "emoji"} onClick={() => setPanel("emoji")}><UiIcon name="smile" size={18} />表情</button>
            <button role="tab" aria-selected={panel === "sticker"} onClick={() => setPanel("sticker")}><UiIcon name="sticker" size={18} />贴图</button>
          </div>
          {panel === "emoji" ? (
            <div className="chat-emoji" role="listbox" aria-label="表情">
              {EMOJI.map((e) => <button key={e} type="button" onClick={() => { setText((t) => t + e); }}>{e}</button>)}
            </div>
          ) : !packs ? <p className="muted chat-panel-empty">正在加载…</p> : packs.length === 0 ? (
            <p className="muted chat-panel-empty">还没有贴图。在<Link to="/rewards">积分商城</Link>兑换表情包后，就能在聊天里发送。</p>
          ) : (
            <>
              {packs.length > 1 && <div className="chat-pack-tabs">{packs.map((p, i) => <button key={p.pack} type="button" aria-pressed={i === packIdx} onClick={() => setPackIdx(i)}><img src={p.stickers[0]?.url} alt={p.title} title={p.title} /></button>)}</div>}
              <div className="chat-sticker-grid" role="listbox" aria-label={packs[packIdx]?.title}>
                {(packs[packIdx] ?? packs[0]!).stickers.map((s) => {
                  const p = packs[packIdx] ?? packs[0]!;
                  return <button key={s.n} type="button" onClick={() => { setPanel(null); void onSend({ kind: "sticker", sticker: { pack: p.pack, n: s.n } }, { sticker: { url: s.url, animated: s.animated, title: p.title } }); }} aria-label={`发送 ${p.title} 第 ${s.n + 1} 张`}><img src={s.url} alt="" loading="lazy" /></button>;
                })}
              </div>
            </>
          )}
        </div>
      )}
      {panel === "more" && !rec && (
        <div className="chat-panel chat-more-panel">
          <button type="button" onClick={() => fileRef.current?.click()}><span><UiIcon name="image" size={26} /></span>图片</button>
          <button type="button" onClick={() => vidRef.current?.click()}><span><UiIcon name="video" size={26} /></span>短视频<small>60 秒内</small></button>
          <button type="button" onClick={() => setPanel("sticker")}><span><UiIcon name="sticker" size={26} /></span>贴图</button>
          <button type="button" onClick={() => { setPanel(null); onRedpacket(); }}><span className="rp"><UiIcon name="redpacket" size={26} /></span>积分红包</button>
          <button type="button" onClick={() => { setPanel(null); onShowcase(); }}><span><UiIcon name="star" size={26} /></span>晒卡<small>每天 {SHOWCASE_LIMIT} 张</small></button>
        </div>
      )}
    </div>
  );
}

// ── 聊天信息（私信 / 群设置）─────────────────────────────────────
function InfoDrawer({ d, onClose, onChanged, onLeft, onPat, onSearch, onOpenImage }: {
  d: ConvDetail; onClose: () => void; onChanged: () => Promise<void>; onLeft: () => void;
  onPat: (pid: string | null) => void; onSearch: () => void; onOpenImage: (imgs: { url: string; width: number | null; height: number | null }[], start: number) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [invite, setInvite] = useState(false);
  const [edit, setEdit] = useState<null | "title" | "announcement" | "password" | "nickname">(null);
  const [gallery, setGallery] = useState(false);
  const [requests, setRequests] = useState(false);
  const [muteFor, setMuteFor] = useState(false);
  const myNick = d.members.find((x) => x.me)?.nickname ?? "";
  const [copied, setCopied] = useState(false);
  const [val, setVal] = useState("");
  const [who, setWho] = useState<Member | null>(null);
  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(true); setErr(null);
    try { await fn(); await onChanged(); after?.(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const patch = (b: Record<string, unknown>) => act(() => api("PATCH", `/chat/conversations/${d.id}`, b));
  const exclude = useMemo(() => d.members.map((m) => m.profile_id ?? ""), [d.members]);
  return <Sheet title={d.kind === "dm" ? "聊天信息" : `群聊信息（${d.member_count}）`} onClose={onClose}>
    {err && <div className="alert error">{err}</div>}
    {d.kind === "dm" && d.peer ? (
      <Link to={d.peer.profile_id ? `/u/${d.peer.profile_id}` : "#"} className="chat-peer"><Avatar name={d.peer.name} src={d.peer.avatar_url} size={52} /><span><b>{d.peer.name}</b><small className="muted">@{d.peer.login_name} · 查看主页 ›</small></span></Link>
    ) : (
      <>
        <div className="chat-members">
          {d.members.slice(0, 40).map((m) => (
            <button key={m.login_name} type="button" onClick={() => setWho(m)}><Avatar name={m.name} src={m.avatar_url} size={44} /><small className="ellipsis">{m.nickname || m.name}</small>{m.role !== "member" ? <i>{m.role === "owner" ? "群主" : "管理"}</i> : m.muted_until ? <i className="muted-tag">禁言</i> : null}</button>
          ))}
          {d.id !== "cv_adult_verified" && d.status === "active" && (d.kind === "group" || d.me.can_manage) && <button type="button" className="add" onClick={() => setInvite(true)}><span>＋</span><small>邀请</small></button>}
        </div>
        <div className="chat-set">
          <button type="button" disabled={!d.me.can_manage} onClick={() => { setEdit("title"); setVal(d.title); }}><span>群名称</span><small>{d.title} {d.me.can_manage ? "›" : ""}</small></button>
          <button type="button" disabled={!d.me.can_manage} onClick={() => { setEdit("announcement"); setVal(d.announcement); }}><span>群公告</span><small className="ellipsis">{d.announcement || (d.me.can_manage ? "未设置 ›" : "无")}</small></button>
          {d.me.can_manage && <label><span>全员禁言</span><input type="checkbox" checked={d.mute_all} disabled={busy} onChange={(e) => void patch({ mute_all: e.target.checked })} /></label>}
          {d.group_no && (
            <button type="button" onClick={() => { const link = `${location.origin}/messages/join/${d.group_no}`; void navigator.clipboard?.writeText(`群聊「${d.title}」群号 ${d.group_no}${d.has_password ? "（需要入群密码）" : ""}，打开链接加入：${link}`); setErr(null); setCopied(true); window.setTimeout(() => setCopied(false), 2000); }}>
              <span>群号</span><small><b className="chat-group-no">{d.group_no}</b> {copied ? "已复制邀请" : "复制邀请链接"}</small>
            </button>
          )}
          {d.me.can_manage && d.kind !== "dm" && (
            <button type="button" onClick={() => { setEdit("password"); setVal(""); }}><span>入群密码</span><small>{d.has_password ? "已设置 · 修改 ›" : "未设置 ›"}</small></button>
          )}
        </div>
        <div className="chat-set">
          <button type="button" onClick={() => { setEdit("nickname"); setVal(myNick); }}><span>我在本群的昵称</span><small>{myNick || "未设置"} ›</small></button>
          {d.me.can_manage && <label><span>入群审核</span><input type="checkbox" checked={!!d.join_approval} disabled={busy} onChange={(e) => void act(() => api("POST", `/chat/conversations/${d.id}/approval`, { on: e.target.checked }))} /></label>}
          {d.me.can_manage && (d.join_approval || !!d.pending_requests) && <button type="button" onClick={() => setRequests(true)}><span>入群申请</span><small>{d.pending_requests ? <b className="chat-req-n">{d.pending_requests}</b> : "暂无"} ›</small></button>}
        </div>
        {d.kind === "group" && <p className="muted chat-set-hint">{d.has_password ? "知道群号和入群密码的会员可以直接加入。" : "目前只能由群成员邀请加入；设置入群密码后，会员输入群号和密码就能加入。"}</p>}
      </>
    )}
    <div className="chat-set">
      <button type="button" onClick={onSearch}><span>查找聊天记录</span><small><UiIcon name="search" size={16} /> ›</small></button>
      <button type="button" onClick={() => setGallery(true)}><span>图片与视频</span><small>›</small></button>
    </div>
    <div className="chat-set">
      <label><span>置顶聊天</span><input type="checkbox" checked={d.me.pinned} disabled={busy} onChange={(e) => void patch({ pinned: e.target.checked })} /></label>
      <label><span>消息免打扰</span><input type="checkbox" checked={d.me.muted} disabled={busy} onChange={(e) => void patch({ muted: e.target.checked })} /></label>
    </div>
    <div className="chat-actions">
      {d.kind === "dm" && d.peer && (d.peer.blocked_by_me
        ? <button disabled={busy} onClick={() => void act(() => api("DELETE", `/chat/blocks/${d.peer!.profile_id}`))}>解除拉黑</button>
        : <button className="danger" disabled={busy} onClick={() => { if (confirm(`拉黑「${d.peer!.name}」？拉黑后对方无法给你发私信。`)) void act(() => api("POST", "/chat/blocks", { to: d.peer!.profile_id })); }}>拉黑</button>)}
      {d.kind === "dm" && <button className="danger" disabled={busy} onClick={() => { if (confirm("从列表删除这个聊天？对方再发消息时会重新出现。")) void act(() => api("DELETE", `/chat/conversations/${d.id}`), onLeft); }}>删除聊天</button>}
      {d.kind !== "dm" && d.status === "active" && !(d.kind === "official" && d.me.is_owner) && <button className="danger" disabled={busy} onClick={() => { if (confirm("退出这个群聊？")) void act(() => api("DELETE", `/chat/conversations/${d.id}/members/me`), onLeft); }}>退出群聊</button>}
      {d.kind === "group" && d.me.is_owner && d.status === "active" && <button className="danger" disabled={busy} onClick={() => { if (confirm("解散群聊？所有成员都不能再发消息。")) void act(() => api("DELETE", `/chat/conversations/${d.id}`), onLeft); }}>解散群聊</button>}
    </div>
    {edit === "password" && (
      <Sheet title="入群密码" onClose={() => setEdit(null)}>
        <p className="muted" style={{ margin: 0 }}>设置后，会员输入群号 <b>{d.group_no}</b> 和这个密码就能直接加入，不用一个个邀请。4–32 位。</p>
        <input className="chat-input" value={val} maxLength={32} onChange={(e) => setVal(e.target.value)} placeholder="新的入群密码" autoFocus autoComplete="off" />
        <button className="btn primary" disabled={busy || val.trim().length < 4} onClick={() => void act(() => api("PATCH", `/chat/conversations/${d.id}`, { join_password: val.trim() }), () => setEdit(null))}>保存密码</button>
        {d.has_password && <button className="btn ghost" disabled={busy} onClick={() => { if (confirm("取消入群密码？之后只能由成员邀请加入。")) void act(() => api("PATCH", `/chat/conversations/${d.id}`, { join_password: "" }), () => setEdit(null)); }}>取消密码</button>}
      </Sheet>
    )}
    {edit === "nickname" && (
      <Sheet title="我在本群的昵称" onClose={() => setEdit(null)}>
        <p className="muted" style={{ margin: 0 }}>只在这个群里显示，最多 16 字；留空就恢复用平台昵称。</p>
        <input className="chat-input" value={val} maxLength={16} onChange={(e) => setVal(e.target.value)} autoFocus />
        <button className="btn primary" disabled={busy} onClick={() => void act(() => api("PUT", `/chat/conversations/${d.id}/nickname`, { nickname: val.trim() }), () => setEdit(null))}>保存</button>
      </Sheet>
    )}
    {gallery && <GallerySheet convId={d.id} onClose={() => setGallery(false)} onOpenImage={onOpenImage} />}
    {requests && <RequestsSheet convId={d.id} onClose={() => setRequests(false)} onChanged={onChanged} />}
    {edit && edit !== "password" && edit !== "nickname" && (
      <Sheet title={edit === "title" ? "修改群名称" : "群公告"} onClose={() => setEdit(null)}>
        {edit === "title" ? <input className="chat-input" value={val} maxLength={30} onChange={(e) => setVal(e.target.value)} autoFocus />
          : <textarea className="chat-input" rows={5} value={val} maxLength={500} onChange={(e) => setVal(e.target.value)} autoFocus />}
        <button className="btn primary" disabled={busy || (edit === "title" && !val.trim())} onClick={() => void act(() => api("PATCH", `/chat/conversations/${d.id}`, { [edit]: val.trim() }), () => setEdit(null))}>保存</button>
      </Sheet>
    )}
    {who && (
      <Sheet title={who.nickname ? `${who.nickname}（${who.name}）` : who.name} onClose={() => { setWho(null); setMuteFor(false); }}>
        {who.muted_until && <p className="muted" style={{ margin: 0 }}>禁言到 {timeText(who.muted_until)}</p>}
        {muteFor ? (
          <div className="chat-actions">
            {([[10, "10 分钟"], [60, "1 小时"], [720, "12 小时"], [1440, "1 天"], [10080, "7 天"], [43200, "30 天"]] as const).map(([min, label]) => (
              <button key={min} disabled={busy} onClick={() => void act(() => api("POST", `/chat/conversations/${d.id}/members/${who.profile_id}/mute`, { minutes: min }), () => { setMuteFor(false); setWho(null); })}>禁言 {label}</button>
            ))}
            <button onClick={() => setMuteFor(false)}>返回</button>
          </div>
        ) : (
        <div className="chat-actions">
          {who.profile_id && <Link className="btn" to={`/u/${who.profile_id}`}>查看主页</Link>}
          {!who.me && who.profile_id && <button onClick={async () => { const r = await api<{ id: string }>("POST", "/chat/dm", { to: who.profile_id }); window.location.assign(`/messages/${r.data.id}`); }}>发私信</button>}
          {who.profile_id && d.status === "active" && <button onClick={() => { onPat(who.profile_id); setWho(null); onClose(); }}>{who.me ? "拍拍自己" : "拍一拍"}</button>}
          {!who.me && d.me.can_manage && who.role !== "owner" && (who.muted_until
            ? <button disabled={busy} onClick={() => void act(() => api("POST", `/chat/conversations/${d.id}/members/${who.profile_id}/mute`, { minutes: 0 }), () => setWho(null))}>解除禁言</button>
            : <button disabled={busy} onClick={() => setMuteFor(true)}>禁言…</button>)}
          {!who.me && d.kind === "group" && d.me.is_owner && <button disabled={busy} onClick={() => { if (confirm(`把群主转让给「${who.name}」？你会变成管理员。`)) void act(() => api("POST", `/chat/conversations/${d.id}/transfer`, { to: who.profile_id }), () => setWho(null)); }}>转让群主</button>}
          {!who.me && d.me.is_owner && who.role !== "owner" && <button disabled={busy} onClick={() => void act(() => api("POST", `/chat/conversations/${d.id}/members/${who.profile_id}/role`, { role: who.role === "admin" ? "member" : "admin" }), () => setWho(null))}>{who.role === "admin" ? "取消管理员" : "设为管理员"}</button>}
          {!who.me && d.me.can_manage && who.role !== "owner" && <button className="danger" disabled={busy} onClick={() => { if (confirm(`把「${who.name}」移出群聊？`)) void act(() => api("DELETE", `/chat/conversations/${d.id}/members/${who.profile_id}`), () => setWho(null)); }}>移出群聊</button>}
        </div>
        )}
      </Sheet>
    )}
    {invite && <PickUsersSheet mode="invite" convId={d.id} exclude={exclude} onClose={() => setInvite(false)} onDone={() => { setInvite(false); void onChanged(); }} />}
  </Sheet>;
}

// ── 输入群号加入 /messages/join(/:no) ─────────────────────────────
export function JoinGroupPage() {
  const { no: noParam } = useParams();
  const { me, loading } = useSession();
  const nav = useNavigate();
  const [no, setNo] = useState(noParam ?? "");
  const [g, setG] = useState<null | { id: string; kind: string; title: string; group_no: number; member_count: number; max_members: number; has_password: boolean; joined: boolean; joinable: boolean }>(null);
  const [pw, setPw] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lookup = async (v: string) => {
    setErr(null); setG(null);
    if (!/^\d{4,10}$/.test(v.trim())) { setErr("请输入正确的群号"); return; }
    try { setG((await api<NonNullable<typeof g>>("GET", `/chat/groups/lookup?no=${v.trim()}`)).data); } catch (e) { setErr(errorText(e)); }
  };
  useEffect(() => { if (me && noParam) void lookup(noParam); }, [me, noParam]); // eslint-disable-line react-hooks/exhaustive-deps
  if (loading) return <p className="muted">正在加载…</p>;
  if (!me) return <Navigate to="/login" replace state={{ from: noParam ? `/messages/join/${noParam}` : "/messages/join" }} />;
  return (
    <div className="chat-home chat-join">
      <header className="chat-home-head"><Link to="/messages" className="chat-back" aria-label="返回"><UiIcon name="back" size={22} /></Link><h1>加入群聊</h1><span /></header>
      <form className="card stack" onSubmit={(e) => { e.preventDefault(); void lookup(no); }}>
        <label className="chat-join-label" htmlFor="gno"><UiIcon name="hash" size={18} />群号</label>
        <div className="row" style={{ gap: 8 }}>
          <input id="gno" className="chat-input" inputMode="numeric" value={no} maxLength={10} onChange={(e) => setNo(e.target.value.replace(/\D/g, ""))} placeholder="请输入群号" />
          <button className="btn">查找</button>
        </div>
      </form>
      {err && <div className="alert error" role="alert">{err}</div>}
      {g && (
        <section className="card stack chat-join-card">
          <div className="row" style={{ gap: 12, alignItems: "center" }}>
            <ConvAvatar c={{ kind: g.kind, title: g.title, avatar_url: null }} size={56} />
            <div><b>{g.title}</b><small className="muted" style={{ display: "block" }}>群号 {g.group_no} · {g.member_count} / {g.max_members} 人{g.kind === "official" ? " · 官方群" : ""}</small></div>
          </div>
          {g.joined ? <Link className="btn primary" to={`/messages/${g.id}`}>你已在群里，进入聊天</Link>
            : !g.joinable ? <p className="muted">这个群没有开放群号加入，请请群成员邀请你。</p>
            : (
              <form className="stack" onSubmit={async (e) => {
                e.preventDefault(); setBusy(true); setErr(null);
                try {
                  const r = await api<{ id: string; pending?: boolean; message?: string }>("POST", `/chat/conversations/${g.id}/join`, { password: pw });
                  if (r.data.pending) setErr(r.data.message ?? "已送出入群申请，等群主或管理员同意"); else nav(`/messages/${g.id}`);
                } catch (e2) { setErr(errorText(e2)); } finally { setBusy(false); }
              }}>
                {g.has_password && <><label className="chat-join-label" htmlFor="gpw"><UiIcon name="lock" size={18} />入群密码</label><input id="gpw" className="chat-input" value={pw} maxLength={32} onChange={(e) => setPw(e.target.value)} placeholder="向群主索取入群密码" autoComplete="off" /></>}
                <button className="btn primary" disabled={busy || (g.has_password && pw.length < 4)}>{busy ? "正在加入…" : "加入群聊"}</button>
              </form>
            )}
        </section>
      )}
    </div>
  );
}

// ── 分享到聊天（剧集 / 二创 / 帖子 / 小说）──────────────────────────
export function ShareToChatSheet({ share, onClose }: { share: { type: "content" | "post" | "novel" | "series" | "podcast" | "reward"; id: string; title: string }; onClose: () => void }) {
  const { me } = useSession();
  const [list, setList] = useState<ConvItem[] | null>(null);
  const [note, setNote] = useState("");
  const [sent, setSent] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (me) api<ConvItem[]>("GET", "/chat/conversations").then((r) => setList(r.data.filter((c) => c.status === "active"))).catch((e) => setErr(errorText(e))); }, [me]);
  if (!me) return <Sheet title="分享给好友" onClose={onClose}><p>请先 <Link to="/login">登录</Link>。</p></Sheet>;
  return <Sheet title="分享给好友" onClose={onClose}>
    <div className="chat-share-preview"><UiIcon name="share" size={16} />{share.title}</div>
    <input className="chat-input" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="说点什么（选填）" />
    {err && <div className="alert error">{err}</div>}
    {!list ? <p className="muted">正在加载…</p> : list.length === 0 ? <p className="muted">还没有聊天。先去会员主页点「私信」，或加入官方群。</p> : (
      <ul className="chat-pick-list">
        {list.map((c) => (
          <li key={c.id}>
            <button type="button" disabled={sent.includes(c.id)} onClick={async () => {
              try { await api("POST", `/chat/conversations/${c.id}/messages`, { kind: "share", share: { type: share.type, id: share.id }, body: note, client_id: randomId() }); setSent((s) => [...s, c.id]); } catch (e) { setErr(errorText(e)); }
            }}>
              <ConvAvatar c={c} size={36} /><span className="chat-list-main"><b className="ellipsis">{c.title}</b></span><small className="muted">{sent.includes(c.id) ? "已发送 ✓" : "发送"}</small>
            </button>
          </li>
        ))}
      </ul>
    )}
  </Sheet>;
}

// ── 搜索聊天记录（本会话 / 全部）────────────────────────────────────
function SearchSheet({ convId, onClose, onPick }: { convId?: string; onClose: () => void; onPick?: (id: string) => void }) {
  const nav = useNavigate();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Msg[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const k = q.trim();
    if (!k) { setHits(null); return; }
    const t = window.setTimeout(() => {
      api<Msg[]>("GET", convId ? `/chat/conversations/${convId}/search?q=${encodeURIComponent(k)}` : `/chat/search?q=${encodeURIComponent(k)}`).then((r) => setHits(r.data)).catch((e) => setErr(errorText(e)));
    }, 320);
    return () => window.clearTimeout(t);
  }, [q, convId]);
  return <Sheet title={convId ? "查找聊天记录" : "搜索全部聊天"} onClose={onClose}>
    <input className="chat-input" autoFocus value={q} maxLength={40} onChange={(e) => setQ(e.target.value)} placeholder="搜索文字消息" aria-label="搜索关键词" />
    {err && <div className="alert error">{err}</div>}
    {hits && hits.length === 0 && <p className="muted">没有找到相关消息</p>}
    <ul className="chat-pick-list chat-search-hits">
      {(hits ?? []).map((m) => (
        <li key={m.id}><button type="button" onClick={() => (convId ? onPick?.(m.id) : nav(`/messages/${m.conv_id}`))}>
          <Avatar name={m.sender?.name ?? "?"} src={m.sender?.avatar_url ?? null} size={34} />
          <span className="chat-list-main"><b className="ellipsis">{m.sender?.name}{m.conv_title ? <small className="muted"> · {m.conv_title}</small> : null}</b><small className="ellipsis"><Highlight text={previewText(m)} q={q.trim()} /></small></span>
          <small className="muted">{timeText(m.created_at)}</small>
        </button></li>
      ))}
    </ul>
  </Sheet>;
}
function Highlight({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<mark>{text.slice(i, i + q.length)}</mark>{text.slice(i + q.length)}</>;
}

// ── 我的收藏 ─────────────────────────────────────────────────────
function FavoritesSheet({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const [list, setList] = useState<Msg[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Msg[]>("GET", "/chat/favorites").then((r) => setList(r.data)).catch((e) => setErr(errorText(e))); }, []);
  return <Sheet title="我的收藏" onClose={onClose}>
    {err && <div className="alert error">{err}</div>}
    {!list ? <p className="muted">正在加载…</p> : list.length === 0 ? <p className="muted">还没有收藏。长按聊天消息，点「收藏」就会出现在这里。</p> : (
      <ul className="chat-fav-list">
        {list.map((m) => (
          <li key={m.id}>
            <div className="chat-fav-head"><b>{m.sender?.name}</b><small className="muted">{m.conv_title} · {timeText(m.created_at)}</small></div>
            {m.kind === "image" && m.media ? <img className="chat-fav-img" src={m.media.url} alt="图片" loading="lazy" />
              : m.kind === "video" && m.media ? <video className="chat-fav-img" src={m.media.url} controls playsInline preload="metadata" />
              : m.kind === "voice" && m.media ? <VoicePlayer url={m.media.url} ms={m.media.duration_ms ?? 0} mine={false} />
              : m.kind === "sticker" && m.sticker ? <img className="chat-sticker" src={m.sticker.url} alt="表情" loading="lazy" />
              : m.kind === "share" && m.share ? <Link className="chat-share" to={m.share.url}><span><b>{m.share.title}</b><small>{m.share.label}</small></span></Link>
              : <p className="chat-fav-text">{m.body}</p>}
            <div className="chat-fav-ops">
              <button type="button" className="btn small ghost" onClick={() => nav(`/messages/${m.conv_id}`)}>去聊天</button>
              <button type="button" className="btn small ghost" onClick={async () => { try { await api("DELETE", `/chat/messages/${m.id}/favorite`); setList((l) => (l ?? []).filter((x) => x.id !== m.id)); } catch (e) { setErr(errorText(e)); } }}>取消收藏</button>
            </div>
          </li>
        ))}
      </ul>
    )}
  </Sheet>;
}

// ── 转发：最多同时选 9 个聊天 ─────────────────────────────────────
function ForwardSheet({ m, onClose, onError }: { m: Msg; onClose: () => void; onError: (s: string) => void }) {
  const [list, setList] = useState<ConvItem[] | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<ConvItem[]>("GET", "/chat/conversations").then((r) => setList(r.data.filter((c) => c.status === "active"))).catch((e) => onError(errorText(e))); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <Sheet title="转发给" onClose={onClose}>
    <div className="chat-share-preview"><UiIcon name="forward" size={16} />{previewText(m)}</div>
    {!list ? <p className="muted">正在加载…</p> : (
      <ul className="chat-pick-list">
        {list.map((c) => {
          const on = picked.includes(c.id);
          return <li key={c.id}><button type="button" aria-pressed={on} onClick={() => setPicked((p) => (on ? p.filter((x) => x !== c.id) : p.length >= 9 ? p : [...p, c.id]))}>
            <ConvAvatar c={c} size={36} /><span className="chat-list-main"><b className="ellipsis">{c.title}</b></span><i className={`chat-check${on ? " on" : ""}`} aria-hidden="true">{on ? "✓" : ""}</i>
          </button></li>;
        })}
      </ul>
    )}
    <button className="btn primary" disabled={busy || !picked.length} onClick={async () => {
      setBusy(true);
      try { const r = await api<{ sent: number }>("POST", `/chat/messages/${m.id}/forward`, { to: picked }); onError(`已转发到 ${r.data.sent} 个聊天`); onClose(); } catch (e) { onError(errorText(e)); } finally { setBusy(false); }
    }}>{busy ? "转发中…" : `转发（${picked.length}/9）`}</button>
  </Sheet>;
}

// ── 群相册：图片与视频 ───────────────────────────────────────────
function GallerySheet({ convId, onClose, onOpenImage }: { convId: string; onClose: () => void; onOpenImage: (imgs: { url: string; width: number | null; height: number | null }[], start: number) => void }) {
  const [list, setList] = useState<Msg[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Msg[]>("GET", `/chat/conversations/${convId}/gallery`).then((r) => setList(r.data)).catch((e) => setErr(errorText(e))); }, [convId]);
  const imgs = (list ?? []).filter((m) => m.kind === "image" && m.media).map((m) => ({ id: m.id, url: m.media!.url, width: m.media!.width, height: m.media!.height }));
  return <Sheet title="图片与视频" onClose={onClose}>
    {err && <div className="alert error">{err}</div>}
    {!list ? <p className="muted">正在加载…</p> : list.length === 0 ? <p className="muted">还没有图片或视频</p> : (
      <div className="chat-gallery">
        {list.map((m) => m.media && (m.kind === "image"
          ? <button key={m.id} type="button" onClick={() => onOpenImage(imgs, Math.max(0, imgs.findIndex((x) => x.id === m.id)))}><img src={m.media.url} alt="图片" loading="lazy" /></button>
          : <video key={m.id} src={m.media.url} controls playsInline preload="metadata" />))}
      </div>
    )}
  </Sheet>;
}

// ── 入群申请（开了入群审核的群）────────────────────────────────────
function RequestsSheet({ convId, onClose, onChanged }: { convId: string; onClose: () => void; onChanged: () => Promise<void> }) {
  const [list, setList] = useState<Array<{ profile_id: string | null; name: string; avatar_url: string | null; note: string; created_at: string }> | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<NonNullable<typeof list>>("GET", `/chat/conversations/${convId}/requests`).then((r) => setList(r.data)).catch((e) => setErr(errorText(e))), [convId]);
  useEffect(() => { void load(); }, [load]);
  const decide = async (pid: string | null, approve: boolean) => {
    if (!pid) return;
    try { await api("POST", `/chat/conversations/${convId}/requests/${pid}`, { approve }); await load(); await onChanged(); } catch (e) { setErr(errorText(e)); }
  };
  return <Sheet title="入群申请" onClose={onClose}>
    {err && <div className="alert error">{err}</div>}
    {!list ? <p className="muted">正在加载…</p> : list.length === 0 ? <p className="muted">没有待处理的申请</p> : (
      <ul className="chat-pick-list">
        {list.map((r) => (
          <li key={r.profile_id ?? r.name}><div className="chat-req-row">
            <Avatar name={r.name} src={r.avatar_url} size={36} /><span className="chat-list-main"><b>{r.name}</b><small className="muted">{r.note || "申请加入"} · {timeText(r.created_at)}</small></span>
            <button className="btn small ghost" onClick={() => void decide(r.profile_id, false)}>拒绝</button>
            <button className="btn small primary" onClick={() => void decide(r.profile_id, true)}>同意</button>
          </div></li>
        ))}
      </ul>
    )}
  </Sheet>;
}

// ── 积分红包：发 / 领 ────────────────────────────────────────────
function RedpacketSendSheet({ convId, dm, memberCount, onClose, onError }: { convId: string; dm: boolean; memberCount: number; onClose: () => void; onError: (s: string) => void }) {
  const [mode, setMode] = useState<"lucky" | "equal">(dm ? "equal" : "lucky");
  const [total, setTotal] = useState("");
  const [count, setCount] = useState(dm ? "1" : String(Math.min(5, Math.max(1, memberCount))));
  const [greeting, setGreeting] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const t = Math.floor(Number(total) || 0), n = Math.floor(Number(count) || 0);
  const pay = mode === "equal" ? t * n : t;
  const maxN = dm ? 1 : Math.min(100, memberCount);
  const why = !dm && n <= 0 ? "请填红包个数" : n > maxN ? `红包个数最多 ${maxN} 个（不能超过群人数）` : t <= 0 ? (mode === "equal" && !dm ? "请填每个红包的积分" : "请填总积分") : pay > 1000 ? "一个红包最多 1000 积分" : pay < n ? `总积分要至少 ${n}（每个红包至少 1 积分）` : "";
  const ok = !why;
  return <Sheet title="发积分红包" onClose={onClose}>
    {!dm && (
      <div className="chat-seg" role="tablist">
        <button role="tab" aria-selected={mode === "lucky"} onClick={() => setMode("lucky")}>拼手气</button>
        <button role="tab" aria-selected={mode === "equal"} onClick={() => setMode("equal")}>普通（每人一样）</button>
      </div>
    )}
    {!dm && <label className="chat-rp-field"><span>红包个数</span><input className="chat-input" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, ""))} placeholder={`最多 ${Math.min(100, memberCount)} 个`} /></label>}
    <label className="chat-rp-field"><span>{mode === "equal" && !dm ? "每个积分" : "总积分"}</span><input className="chat-input" inputMode="numeric" value={total} onChange={(e) => setTotal(e.target.value.replace(/\D/g, ""))} placeholder="1–1000" /></label>
    <input className="chat-input" value={greeting} maxLength={30} onChange={(e) => setGreeting(e.target.value)} placeholder="恭喜发财，大吉大利" aria-label="祝福语" />
    <p className="muted chat-set-hint">共扣 <b>{pay || 0}</b> 积分。24 小时没被领完的会自动退回；每天最多发 2000 积分。</p>
    {why && (total || count) ? <p className="chat-rp-why" role="alert">{why}</p> : null}
    {err && <div className="alert error">{err}</div>}
    <button className="btn primary chat-rp-btn" disabled={busy || !ok} onClick={async () => {
      setBusy(true); setErr(null);
      try { await api("POST", `/chat/conversations/${convId}/redpackets`, { mode: dm ? "equal" : mode, total: t, count: dm ? 1 : n, greeting: greeting.trim() }); onClose(); }
      catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
    }}>{busy ? "正在发送…" : `塞进红包（${pay || 0} 积分）`}</button>
  </Sheet>;
}

interface RpView { need_speak?: boolean; rain?: boolean; id: string; mode: string; greeting: string; total: number; count: number; remaining_count: number; sender: { name: string; avatar_url: string | null }; mine: boolean; expired: boolean; refunded: boolean; my_points: number | null; got?: number | null;
  claims: { profile_id: string | null; name: string; avatar_url: string | null; points: number; at: string; best: boolean }[] }
function RedpacketOpenSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const [rp, setRp] = useState<RpView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  useEffect(() => { api<RpView>("GET", `/chat/redpackets/${id}`).then((r) => setRp(r.data)).catch((e) => setErr(errorText(e))); }, [id]);
  const canOpen = rp && rp.my_points == null && rp.remaining_count > 0 && !rp.expired && !rp.refunded;
  return <Sheet title="积分红包" onClose={onClose}>
    {err && <div className="alert error">{err}</div>}
    {!rp ? <p className="muted">正在加载…</p> : (
      <div className="chat-rp-open">
        <Avatar name={rp.sender.name} src={rp.sender.avatar_url} size={48} />
        <b>{rp.sender.name} 的红包</b>
        <p>{rp.greeting}</p>
        {rp.my_points != null ? <div className="chat-rp-got"><strong>{rp.my_points}</strong> 积分<small>已存入你的积分</small></div>
          : canOpen ? <button type="button" className={`chat-rp-coin${opening ? " spin" : ""}`} disabled={opening} onClick={async () => {
            setOpening(true);
            try { const r = await api<RpView>("POST", `/chat/redpackets/${id}/open`); window.setTimeout(() => { setRp(r.data); setOpening(false); if (r.data.need_speak) setErr("先在群里聊两句（有效发言），再来抢积分雨"); }, 600); }
            catch (e) { setErr(errorText(e)); setOpening(false); }
          }}>开</button>
          : rp.need_speak ? <p className="muted">积分雨只给最近 15 分钟在群里有效发言的人，先聊两句再来抢吧</p>
          : <p className="muted">{rp.refunded || rp.expired ? "红包已过期" : rp.remaining_count === 0 ? "手慢了，红包派完了" : "等待对方领取"}</p>}
        <small className="muted chat-rp-sum">已领取 {rp.count - rp.remaining_count}/{rp.count} 个 · 共 {rp.total} 积分{rp.remaining_count > 0 && !rp.expired && !rp.refunded ? ` · 剩 ${rp.claims.length ? rp.total - rp.claims.reduce((a, c) => a + c.points, 0) : rp.total} 积分` : ""}</small>
        {rp.claims.length > 0 && (
          <ul className="chat-rp-claims">
            {rp.claims.map((c) => <li key={(c.profile_id ?? c.name) + c.at} className={c.best ? "best" : ""}><span className="chat-rp-av"><Avatar name={c.name} src={c.avatar_url} size={36} /></span><span className="chat-rp-who"><b className="ellipsis">{c.name}</b><small>{timeText(c.at)}{c.best && <em>手气最佳</em>}</small></span><strong>{c.points}<small> 积分</small></strong></li>)}
          </ul>
        )}
      </div>
    )}
  </Sheet>;
}
// ── 晒卡：选一张自己的 SR 以上票根 ───────────────────────────────
function ShowcaseSheet({ onClose, onPick }: { onClose: () => void; onPick: (copyId: string) => void }) {
  const [list, setList] = useState<Array<{ id: string; rarity: string; title: string; serial: number; art_url: string }> | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [remaining,setRemaining]=useState<number|null>(null);
  useEffect(()=>{
    let live=true,timer=0;
    async function load(){
      try{const r=await api<{remaining:number;reset_at:number}>("GET","/chat/showcase-quota");
        if(live){setRemaining(r.data.remaining);timer=window.setTimeout(load,Math.max(1000,r.data.reset_at-Date.now()+500));}
      }catch(e){if(live)setErr(errorText(e));}
    }
    void load();return ()=>{live=false;clearTimeout(timer);};
  },[]);
  const RANK: Record<string, number> = { SR: 2, SSR: 3, UR: 4 };
  useEffect(() => { api<NonNullable<typeof list>>("GET", "/me/cards").then((r) => setList(r.data.filter((c) => (RANK[c.rarity] ?? 0) >= 2).sort((a, b) => (RANK[b.rarity] ?? 0) - (RANK[a.rarity] ?? 0)))).catch((e) => setErr(errorText(e))); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <Sheet title="晒卡（SR 以上）" onClose={onClose}>
    <p style={{margin:0}}><b>每人每天限晒 {SHOWCASE_LIMIT} 张{remaining!==null&&`，今日剩余 ${remaining} 张`}</b></p>
    <p className="muted chat-set-hint">私信与群聊共用额度；转发到每个会话各算 1 张，撤回不返还。北京时间零点重置。</p>
    <p className="muted chat-set-hint" style={{ margin: 0 }}>别人点「沾欧气」，你们俩都能拿积分。</p>
    {err && <div className="alert error">{err}</div>}
    {!list ? <p className="muted">正在加载…</p> : list.length === 0 ? <p className="muted">还没有 SR 以上的票根，去<Link to="/cards">卡包</Link>开一包试试手气吧。</p> : (
      <div className="chat-showcase-grid">
        {list.map((c) => <button key={c.id} type="button" className={`r-${c.rarity.toLowerCase()}`} disabled={remaining===0} onClick={() => onPick(c.id)}><img src={c.art_url} alt={c.title} loading="lazy" /><em>{c.rarity}</em><small className="ellipsis">{c.title} · No.{c.serial}</small></button>)}
      </div>
    )}
  </Sheet>;
}
