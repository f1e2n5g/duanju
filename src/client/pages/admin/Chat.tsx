import {ReportPolicy} from "./ReportPolicy";
import {OwnerHistory} from "./OwnerHistory";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { FEED_TOPICS, type FeedTopic } from "../../../shared/chat-topics";

interface Overview {
  owner_view:boolean;
  stats: { dms: number; groups: number; msgs_24h: number; senders_24h: number; open_reports: number };
  groups: Array<{ id: string; title: string; announcement: string; member_count: number; max_members: number; mute_all: number; status: string; sort_order: number; feed_topic: FeedTopic; last_message_at: string | null; created_at: string }>;
  reports: Array<{ id: string; reason: string; detail: string; status: string; created_at: string; resolution: string | null; message_id: string; kind: string; body: string; media_url: string | null; recalled_at: string | null; sent_at: string; conv_kind: string; conv_title: string; sender_name: string; sender_login: string; sender_pid: string | null; muted_until: string | null; reporter_name: string }>;
}
const REASON: Record<string, string> = { harassment: "骚扰辱骂", spam: "广告刷屏", porn: "色情低俗", fraud: "诈骗", other: "其他" };
const KIND: Record<string, string> = { dm: "私信", group: "会员群", official: "官方群" };
const t = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");

/** 后台 › 私信与群聊：官方群管理、聊天举报处理（工作人员只看得到被举报的那条消息） */
export function AdminChat() {
  const [d, setD] = useState<Overview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [form, setForm] = useState<{ title: string; announcement: string; feed_topic: FeedTopic }>({ title: "", announcement: "", feed_topic: "all" });
  const [busy, setBusy] = useState(false);
  const load = () => api<Overview>("GET", "/admin/chat/overview").then((r) => setD(r.data)).catch((e) => setErr(errorText(e)));
  useEffect(() => { void load(); }, []);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setErr(null); setMsg(null);
    try { await fn(); setMsg(ok); await load(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  if (!d) return err ? <div className="alert error">{err}</div> : <p className="muted">正在加载…</p>;
  const open = d.reports.filter((r) => r.status === "open");
  return (
    <div className="stack">
      <h1>私信与群聊</h1>{d.owner_view && <><ReportPolicy/><OwnerHistory/></>}
      {err && <div className="alert error" role="alert">{err}</div>}
      {msg && <div className="alert ok" role="status">{msg}</div>}
      <div className="grid">
        <div className="card stat"><span className="muted">有消息的私信</span><b>{d.stats.dms}</b></div>
        <div className="card stat"><span className="muted">会员群</span><b>{d.stats.groups}</b></div>
        <div className="card stat"><span className="muted">24 小时消息</span><b>{d.stats.msgs_24h}</b></div>
        <div className="card stat"><span className="muted">24 小时发言人数</span><b>{d.stats.senders_24h}</b></div>
        <div className="card stat"><span className="muted">待处理举报</span><b style={{ color: d.stats.open_reports ? "var(--accent)" : undefined }}>{d.stats.open_reports}</b></div>
      </div>

      <section className="card stack">
        <h2 style={{ margin: 0 }}>聊天举报 {open.length > 0 && <span className="tag warn">{open.length} 条待处理</span>}</h2>
        <p className="muted" style={{ margin: 0 }}>为保护隐私，这里只显示被举报的那一条消息，看不到私信全文。</p>
        {d.reports.length === 0 ? <p className="muted">暂无举报。</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>时间</th><th>被举报消息</th><th>发送人</th><th>原因</th><th>处理</th></tr></thead>
              <tbody>
                {d.reports.map((r) => (
                  <tr key={r.id}>
                    <td><small>{t(r.created_at)}<br />{KIND[r.conv_kind]}{r.conv_title ? `·${r.conv_title}` : ""}</small></td>
                    <td style={{ maxWidth: 320 }}>
                      {r.kind === "image" && r.media_url ? <a href={r.media_url} target="_blank" rel="noreferrer">[图片] 查看</a> : r.kind === "voice" && r.media_url ? <audio controls preload="none" src={r.media_url} style={{ maxWidth: 220 }} /> : <span style={{ whiteSpace: "pre-wrap" }}>{r.body || `[${r.kind}]`}</span>}
                      {r.recalled_at && <><br /><small className="muted">已撤回</small></>}
                    </td>
                    <td>{r.sender_pid ? <Link to={`/u/${r.sender_pid}`}>{r.sender_name}</Link> : r.sender_name}<br /><small className="muted">@{r.sender_login}{r.muted_until && new Date(r.muted_until) > new Date() ? ` · 禁言至 ${t(r.muted_until)}` : ""}</small></td>
                    <td>{REASON[r.reason] ?? r.reason}{r.detail && <><br /><small className="muted">{r.detail}</small></>}<br /><small className="muted">举报人 {r.reporter_name}</small></td>
                    <td>
                      {r.status === "open" ? (
                        <div className="row" style={{ gap: 4, flexWrap: "wrap" }}>
                          <button className="btn small" disabled={busy} onClick={() => void run(() => api("POST", `/admin/chat/reports/${r.id}/resolve`, { action: "dismiss" }), "已驳回")}>驳回</button>
                          <button className="btn small" disabled={busy} onClick={() => void run(() => api("POST", `/admin/chat/reports/${r.id}/resolve`, { action: "recall" }), "已撤回该消息")}>撤回消息</button>
                          <button className="btn small danger" disabled={busy} onClick={() => { const n = Number(prompt("撤回并禁言几天？", "7")); if (n > 0) void run(() => api("POST", `/admin/chat/reports/${r.id}/resolve`, { action: "recall_mute", mute_days: Math.min(365, Math.round(n)) }), `已撤回并禁言 ${Math.round(n)} 天`); }}>撤回+禁言</button>
                        </div>
                      ) : <small className="muted">{r.resolution ?? r.status}</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card stack">
        <h2 style={{ margin: 0 }}>官方群</h2>
        <p className="muted" style={{ margin: 0 }}>会员在「消息 › 官方群」可自由加入（上限 5000 人）。群分类决定新作品提醒推到哪个群：例如新播客只推到「播客」群和「综合」群，「闲话家常」群不推。你修改设置后会自动以管理员身份进群，可在前台群里发言、撤回、移出成员。</p>
        <form className="row" style={{ gap: 8, flexWrap: "wrap" }} onSubmit={(e) => { e.preventDefault(); void run(() => api("POST", "/admin/chat/groups", { title: form.title.trim(), announcement: form.announcement.trim(), feed_topic: form.feed_topic }), "官方群已建立").then(() => setForm({ title: "", announcement: "", feed_topic: "all" })); }}>
          <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} maxLength={30} placeholder="群名称，如：武凯凯武官方群" aria-label="群名称" style={{ flex: "1 1 200px" }} />
          <input value={form.announcement} onChange={(e) => setForm({ ...form, announcement: e.target.value })} maxLength={500} placeholder="群公告（选填）" aria-label="群公告" style={{ flex: "2 1 260px" }} />
          <select value={form.feed_topic} onChange={(e) => setForm({ ...form, feed_topic: e.target.value as FeedTopic })} aria-label="群分类">
            {Object.entries(FEED_TOPICS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <button className="btn primary" disabled={busy || !form.title.trim()}>建立官方群</button>
        </form>
        {d.groups.length === 0 ? <p className="muted">还没有官方群。</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>群</th><th>分类</th><th>人数</th><th>最近消息</th><th>设置</th></tr></thead>
              <tbody>
                {d.groups.map((g) => (
                  <tr key={g.id}>
                    <td><b>{g.title}</b>{g.status !== "active" && <span className="tag warn" style={{ marginLeft: 6 }}>已解散</span>}<br /><small className="muted">{g.announcement || "无公告"}</small></td>
                    <td>
                      <select value={g.feed_topic} disabled={busy} aria-label={`「${g.title}」的分类`} onChange={(e) => void run(() => api("PATCH", `/admin/chat/groups/${g.id}`, { feed_topic: e.target.value }), "群分类已更新")}>
                        {Object.entries(FEED_TOPICS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                      </select>
                    </td>
                    <td>{g.member_count} / {g.max_members}</td>
                    <td><small>{t(g.last_message_at)}</small></td>
                    <td>
                      <div className="row" style={{ gap: 4, flexWrap: "wrap" }}>
                        <Link className="btn small" to={`/messages/${g.id}`}>进群</Link>
                        <button className="btn small" disabled={busy} onClick={() => { const a = prompt("群公告", g.announcement); if (a !== null) void run(() => api("PATCH", `/admin/chat/groups/${g.id}`, { announcement: a.trim() }), "公告已更新"); }}>改公告</button>
                        <button className="btn small" disabled={busy} onClick={() => void run(() => api("PATCH", `/admin/chat/groups/${g.id}`, { mute_all: !g.mute_all }), g.mute_all ? "已关闭全员禁言" : "已开启全员禁言")}>{g.mute_all ? "解除禁言" : "全员禁言"}</button>
                        {g.status === "active"
                          ? <button className="btn small danger" disabled={busy} onClick={() => { if (confirm(`解散「${g.title}」？`)) void run(() => api("PATCH", `/admin/chat/groups/${g.id}`, { status: "dissolved" }), "已解散"); }}>解散</button>
                          : <button className="btn small" disabled={busy} onClick={() => void run(() => api("PATCH", `/admin/chat/groups/${g.id}`, { status: "active" }), "已恢复")}>恢复</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
