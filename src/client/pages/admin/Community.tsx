import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { can, useSession } from "../../session";
import { MediaPicker, PostAudio, PostImages, type MediaItem } from "../../components/PostMedia";
import { useReauth } from "./Reauth";

interface Cm { id: string; body_text: string; is_spoiler: number; status: string; is_pinned: number; created_at: string; display_name: string; login_name: string; user_id: string; muted_until: string | null; content_title: string | null; episode_no: number | null; episode_id: string | null }
interface Rp { report_count: number; id: string; reason_code: string; detail_text: string; snapshot_text: string | null; status: string; created_at: string; reporter: string; target_type: string; comment_id: string | null; comment_status: string | null; comment_text: string | null; content_id: string | null; content_kind: string | null; content_status: string | null; content_title: string | null; content_excerpt: string | null; resolution: string | null }
interface Ps { id: string; kind: "official" | "discussion"; title: string; body_text: string; images: MediaItem[]; audio: MediaItem[]; author: { display_name: string }; like_count: number; comment_count: number; is_pinned: boolean; state: string; created_at: string; published_at: string | null; user_id: string; login_name: string; muted_until: string | null; user_registered_at: string }
const REASON: Record<string, string> = { infringement: "侵权", harassment: "人身攻击", spam: "垃圾内容", spoiler: "剧透", other: "其他" };
const STATUS: Record<string, string> = { pending: "待审核", published: "已公开", hidden: "已隐藏", rejected: "未通过" };
const KIND: Record<string, string> = { post: "贴吧帖子", fan_work: "二创作品", official_episode: "正片", official_extra: "花絮/预告/幕后" };
const fmt = (s: string) => new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
type Section = "comments" | "posts" | "reports" | "official";

export function AdminCommunity() {
  const { me } = useSession();
  const canOfficial = can(me, "community.post_official");
  const canModerate = can(me, "community.moderate");
  const reauth = useReauth();
  const [section, setSection] = useState<Section>(canModerate ? "posts" : "official");
  const [status, setStatus] = useState<"pending" | "published" | "hidden" | "rejected">("pending");
  const [cms, setCms] = useState<Cm[] | null>(null);
  const [ps, setPs] = useState<Ps[] | null>(null);
  const [rps, setRps] = useState<Rp[] | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [media, setMedia] = useState<MediaItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [resetKey, setResetKey] = useState(0);

  const load = useCallback(async () => {
    try {
      if (section === "reports") setRps((await api<Rp[]>("GET", "/admin/reports?status=open")).data);
      else if (section === "comments") setCms((await api<Cm[]>("GET", `/admin/comments?status=${status}`)).data);
      else if (section === "posts") setPs((await api<Ps[]>("GET", `/admin/community/posts?status=${status}`)).data);
      else if (section === "official" && !canModerate) setPs([]);
      else if (section === "official") setPs((await api<Ps[]>("GET", "/admin/community/posts?status=published")).data.filter((p) => p.kind === "official"));
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, [section, status, canModerate]);
  useEffect(() => { setCms(null); setRps(null); setPs(null); void load(); }, [load]);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); setMsg({ kind: "ok", text: ok }); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  const moderate = (c: Cm, action: string, label: string) => {
    const reason = action === "approve" ? "审核通过" : prompt(`${label}原因：`);
    if (reason) void act(() => api("POST", `/admin/comments/${c.id}/moderation`, { action, reason }), `已${label}`);
  };
  const moderatePost = (p: Ps, action: string, label: string) => {
    const reason = action === "approve" ? "审核通过" : action === "pin" || action === "unpin" ? label : prompt(`${label}原因：`);
    if (reason) void act(() => api("POST", `/admin/community/posts/${p.id}/moderation`, { action, reason }), `已${label}`);
  };
  /** 彻底删除帖子：连同图片、音频、回复、点赞一起删除，无法恢复（只想暂时不给看请用“隐藏”） */
  const purgePost = (p: Ps) => {
    if (!confirm(`彻底删除帖子《${p.title}》？\n图片、音频、所有回复和点赞会一起删除，无法恢复。\n只想暂时不给看，请改用“隐藏”。`)) return;
    const reason = prompt("删除原因（写入操作记录）：");
    if (reason) void act(() => reauth(() => api("POST", `/admin/community/posts/${p.id}/purge`, { reason })), "已彻底删除");
  };
  const mute = (userId: string, name: string) => {
    const d = prompt(`禁言 ${name} 多少天？（1–7，输入 0 解除禁言）`, "1");
    if (d === null) return;
    const reason = prompt("原因：");
    if (reason) void act(() => api("POST", `/admin/users/${userId}/mute`, { days: Number(d), reason }), Number(d) ? "已禁言" : "已解除禁言");
  };
  async function publishOfficial() {
    try {
      await api("POST", "/admin/community/posts", { title, body_text: body, series_id: null, media_ids: media.map((m) => m.id) });
      setTitle(""); setBody(""); setMedia([]); setResetKey((k) => k + 1);
      setMsg({ kind: "ok", text: "官方动态已发布，贴吧「官方动态」已可看到" });
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  const sections: Array<[Section, string, boolean]> = [
    ["posts", "贴吧帖子", canModerate],
    ["comments", "评论", canModerate],
    ["reports", "举报", canModerate],
    ["official", "发布官方动态", canOfficial],
  ];

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>贴吧管理</h1>
        <Link className="btn small ghost" to="/community" target="_blank">打开前台贴吧 ↗</Link>
      </div>
      <div className="row admin-tabs">
        {sections.filter((s) => s[2]).map(([k, label]) => (
          <button key={k} className={`btn small ${section === k ? "primary" : ""}`} onClick={() => { setSection(k); setStatus("pending"); setMsg(null); }}>{label}</button>
        ))}
      </div>
      {(section === "comments" || section === "posts") && (
        <div className="row">
          {(["pending", "published", "hidden", "rejected"] as const).map((t) => (
            <button key={t} className={`btn small ${status === t ? "" : "ghost"}`} onClick={() => setStatus(t)}>{STATUS[t]}</button>
          ))}
        </div>
      )}
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}

      {section === "comments" && (!cms ? <p className="muted">正在加载…</p> : cms.length === 0 ? <div className="empty">暂无数据</div> : (
        <div className="stack">
          {cms.map((c) => (
            <div className="card" key={c.id}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div><b>{c.display_name}</b> <small>@{c.login_name}</small>{c.muted_until && new Date(c.muted_until) > new Date() && <span className="tag warn">禁言至 {fmt(c.muted_until)}</span>}{c.is_spoiler ? <span className="tag">剧透</span> : null}{c.is_pinned ? <span className="tag accent">置顶</span> : null}</div>
                <small>{c.episode_id ? <Link to={`/watch/${c.episode_id}`}>第 {c.episode_no} 集</Link> : c.content_title} · {fmt(c.created_at)}</small>
              </div>
              <p style={{ margin: "8px 0", whiteSpace: "pre-wrap" }}>{c.body_text}</p>
              <div className="row">
                {c.status === "pending" && <><button className="btn small primary" onClick={() => moderate(c, "approve", "通过")}>通过</button><button className="btn small" onClick={() => moderate(c, "reject", "拒绝")}>拒绝</button></>}
                {c.status === "published" && <><button className="btn small" onClick={() => moderate(c, "hide", "隐藏")}>隐藏</button><button className="btn small ghost" onClick={() => moderate(c, c.is_pinned ? "unpin" : "pin", c.is_pinned ? "取消置顶" : "置顶")}>{c.is_pinned ? "取消置顶" : "置顶"}</button></>}
                {(c.status === "hidden" || c.status === "rejected") && <button className="btn small" onClick={() => moderate(c, "restore", "恢复")}>恢复公开</button>}
                <button className="btn small ghost" onClick={() => mute(c.user_id, c.display_name)}>禁言</button>
              </div>
            </div>
          ))}
        </div>
      ))}

      {(section === "posts" || section === "official") && section === "official" && (
        <section className="card stack">
          <h2>发布官方动态</h2>
          <p className="muted">发布后立即出现在前台贴吧「官方动态」，显示“官方”标签。适合更新预告、拍摄花絮说明、活动公告。可附图片（最多 9 张）和 1 段音频。</p>
          <div className="field"><label htmlFor="op-title">标题（最多 60 字）</label><input id="op-title" maxLength={60} value={title} onChange={(e) => setTitle(e.target.value)} /></div>
          <div className="field"><label htmlFor="op-body">内容（最多 2000 字，纯文字）</label><textarea id="op-body" rows={8} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)} /></div>
          <MediaPicker resetKey={resetKey} onChange={(items, b) => { setMedia(items); setUploading(b); }} />
          <div className="row"><button className="btn primary" disabled={uploading || title.trim().length < 2 || (!body.trim() && media.length === 0)} onClick={() => { if (confirm("确定发布这条官方动态？发布后所有人可见。")) void publishOfficial(); }}>发布</button></div>
          <h3>已发布的官方动态</h3>
        </section>
      )}

      {(section === "posts" || section === "official") && (!ps ? <p className="muted">正在加载…</p> : ps.length === 0 ? <div className="empty">暂无数据</div> : (
        <div className="stack">
          {ps.map((p) => (
            <div className="card" key={p.id}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div>
                  <span className={`tag ${p.kind === "official" ? "accent" : ""}`}>{p.kind === "official" ? "官方动态" : "贴吧"}</span>
                  <b>{p.author.display_name}</b> <small>@{p.login_name} · 注册于 {fmt(p.user_registered_at)}</small>
                  {p.muted_until && new Date(p.muted_until) > new Date() && <span className="tag warn">禁言至 {fmt(p.muted_until)}</span>}
                  {p.is_pinned && <span className="tag accent">置顶</span>}
                </div>
                <small>{fmt(p.published_at ?? p.created_at)} · ♥ {p.like_count} · 💬 {p.comment_count}</small>
              </div>
              <h3 style={{ margin: "8px 0 4px" }}>{p.state === "published" ? <Link to={`/community/p/${p.id}`} target="_blank">{p.title}</Link> : p.title}</h3>
              {p.body_text && <p style={{ margin: "0 0 8px", whiteSpace: "pre-wrap" }}>{p.body_text}</p>}
              {(p.images.length > 0 || p.audio.length > 0) && <div className="stack" style={{ marginBottom: 8 }}><PostImages images={p.images} /><PostAudio audio={p.audio} /></div>}
              {canModerate && (
                <div className="row">
                  {p.state === "pending" && <><button className="btn small primary" onClick={() => moderatePost(p, "approve", "通过")}>通过</button><button className="btn small" onClick={() => moderatePost(p, "reject", "拒绝")}>拒绝</button></>}
                  {p.state === "published" && <><button className="btn small" onClick={() => moderatePost(p, "hide", "隐藏")}>隐藏</button><button className="btn small ghost" onClick={() => moderatePost(p, p.is_pinned ? "unpin" : "pin", p.is_pinned ? "取消置顶" : "置顶")}>{p.is_pinned ? "取消置顶" : "置顶"}</button></>}
                  {(p.state === "hidden" || p.state === "rejected") && <button className="btn small" onClick={() => moderatePost(p, "restore", "恢复")}>恢复公开</button>}
                  {p.kind === "discussion" && <button className="btn small ghost" onClick={() => mute(p.user_id, p.author.display_name)}>禁言作者</button>}
                  <button className="btn small danger" onClick={() => purgePost(p)}>彻底删除</button>
                </div>
              )}
            </div>
          ))}
        </div>
      ))}

      {section === "reports" && (!rps ? <p className="muted">正在加载…</p> : rps.length === 0 ? <div className="empty">暂无待处理举报</div> : (
        <div className="stack">
          {rps.map((r) => (
            <div className="card" key={r.id}>
              <div className="row" style={{ justifyContent: "space-between" }}><b>{REASON[r.reason_code]} · {r.report_count} 人举报 {r.report_count >= 3 && <span className="tag warn">优先处理</span>}</b><small>举报人 @{r.reporter} · {fmt(r.created_at)}</small></div>
              {r.detail_text && <p className="muted">{r.detail_text}</p>}
              {r.target_type === "comment"
                ? <p style={{ whiteSpace: "pre-wrap" }}>被举报评论（{STATUS[r.comment_status ?? ""] ?? r.comment_status}）：{r.snapshot_text}</p>
                : <p style={{ whiteSpace: "pre-wrap" }}>被举报{KIND[r.content_kind ?? ""] ?? "内容"}：<b>{r.content_title}</b>{r.content_kind === "post" && r.content_excerpt ? `\n${r.content_excerpt}` : ""}{r.content_kind === "post" && r.content_status === "published" && <> <Link to={`/community/p/${r.content_id}`} target="_blank">查看</Link></>}</p>}
              <div className="row">
                {r.target_type === "comment" && <button className="btn small danger" onClick={() => { const x = prompt("处理说明："); if (x) void act(() => api("POST", `/admin/reports/${r.id}/resolve`, { action: "hide_comment", reason: x }), "已隐藏该评论"); }}>隐藏评论</button>}
                {r.content_kind === "fan_work" && <><Link className="btn small" to={`/posts/${r.content_id}`} target="_blank">查看二创</Link><button className="btn small danger" onClick={() => { const reason = prompt("隐藏作品的原因："); if (reason) void act(() => api("POST", `/admin/reports/${r.id}/resolve`, { action: "hide_fan_work", reason }), "已隐藏二创作品"); }}>隐藏二创</button></>}
                {r.content_kind === "post" && <button className="btn small danger" onClick={() => { const x = prompt("处理说明："); if (x) void act(() => api("POST", `/admin/reports/${r.id}/resolve`, { action: "hide_post", reason: x }), "已隐藏该帖子"); }}>隐藏帖子</button>}
                <button className="btn small" onClick={() => { const x = prompt("驳回说明：", "未发现违规"); if (x) void act(() => api("POST", `/admin/reports/${r.id}/resolve`, { action: "dismiss", reason: x }), "已驳回举报"); }}>驳回</button>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
