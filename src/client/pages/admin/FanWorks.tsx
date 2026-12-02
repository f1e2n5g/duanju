import { useCallback, useEffect, useState } from "react";
import { can, useSession } from "../../session";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { Player, type PlaybackSession } from "../../components/Player";
import { useReauth } from "./Reauth";
import { FAN_MIN_SHORT_SIDE, FAN_VIOLATION_CATEGORIES, FAN_WARNING_LABEL, episodeRangeText } from "../../../shared/fanwork";
import { APPEAL_STATUS, fmtTime, penaltyText, type FanViolation } from "../fan-violations";

/** 记违规：下架作品并按累进规则处罚作者（第一次警告、第二次起禁投 3 天、红线永久禁投） */
function ViolationDialog({ target, onClose, onDone }: { target: { content_id: string; title: string; report_id?: string } | null; onClose: () => void; onDone: (text: string) => void }) {
  const [category, setCategory] = useState("");
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setCategory(""); setReason(""); setErr(null); }, [target]);
  if (!target) return null;
  const redline = FAN_VIOLATION_CATEGORIES.find((c) => c.key === category)?.redline;
  async function send() {
    setBusy(true); setErr(null);
    try {
      const r = await api<{ penalty: string; ban_until: string | null; took_down: boolean }>("POST", `/admin/fanworks/${target!.content_id}/violations`, { category, reason, ...(target!.report_id ? { report_id: target!.report_id } : {}) });
      const p = r.data.penalty === "permanent" ? "作者已被永久禁止投稿" : r.data.penalty === "suspend" ? `作者禁止投稿至 ${fmtTime(r.data.ban_until)}` : "作者收到第一次警告";
      onDone(`已记违规${r.data.took_down ? "并下架作品" : ""}；${p}`);
    } catch (e) { setErr(errorText(e)); }
    finally { setBusy(false); }
  }
  return (
    <section className="card stack" style={{ borderColor: "var(--danger)" }}>
      <b>记违规：《{target.title}》</b>
      <small className="muted">作品会立即下架（文件保留，不删除），作者收到通知。处罚按作者此前仍有效的违规次数自动决定：第一次警告，第二次起每次禁止投稿 3 天；红线类别直接永久禁止投稿。作者可申诉一次。</small>
      <div className="field"><label htmlFor="vc">违规类型</label>
        <select id="vc" value={category} onChange={(e) => setCategory(e.target.value)}>
          <option value="" disabled>请选择</option>
          {FAN_VIOLATION_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.redline ? "【红线】" : ""}{c.label}</option>)}
        </select>
      </div>
      {redline && <div className="alert warn">红线类别：作者会被永久禁止投稿。</div>}
      <div className="field"><label htmlFor="vr">说明（作者会看到）</label><textarea id="vr" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例如：00:42–01:10 连续使用正片 28 秒，超过每段 15 秒" /></div>
      {err && <div className="alert error" role="status">{err}</div>}
      <div className="row">
        <button className="btn small danger" disabled={busy || !category || !reason.trim()} onClick={() => void send()}>{busy ? "正在处理…" : "确认记违规"}</button>
        <button className="btn small ghost" onClick={onClose}>取消</button>
      </div>
    </section>
  );
}

type AdminViolation = FanViolation & { user_id: string; login_name: string; display_name: string | null; created_by_login: string | null; user_active_count: number };

/** 违规记录与申诉：待回复申诉（按截止时间）/ 全部违规 */
function FanViolationsAdmin() {
  const [view, setView] = useState<"appeals" | "all">("appeals");
  const [items, setItems] = useState<AdminViolation[] | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setItems((await api<AdminViolation[]>("GET", `/admin/fan-violations?view=${view}`)).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, [view]);
  useEffect(() => { setItems(null); void load(); }, [load]);
  async function decide(v: AdminViolation, decision: "upheld" | "overturned") {
    const reply = prompt(decision === "overturned" ? "申诉成立：撤销违规（解除禁投；因此下架的作品恢复上架）。给作者的回复：" : "申诉不成立：维持原处理。给作者的回复：")?.trim();
    if (!reply) return;
    try {
      const r = await api<{ restored: boolean }>("POST", `/admin/fan-appeals/${v.appeal!.id}`, { decision, reply });
      setMsg({ kind: "ok", text: decision === "overturned" ? `已撤销违规${r.data.restored ? "，作品已恢复上架" : ""}` : "已维持原处理并回复作者" });
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }
  return <section className="stack">
    <div className="row">
      <button className={`btn small ${view === "appeals" ? "primary" : ""}`} onClick={() => setView("appeals")}>待回复申诉</button>
      <button className={`btn small ${view === "all" ? "primary" : ""}`} onClick={() => setView("all")}>全部违规记录</button>
    </div>
    {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
    {items === null ? <p className="muted">正在加载…</p> : items.length === 0 ? <div className="empty">{view === "appeals" ? "没有待回复的申诉" : "还没有违规记录"}</div> : items.map((v) => (
      <article key={v.id} className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <b>{v.content_title ? `《${v.content_title}》` : "（作品已删除）"}</b>
          <span className="row">
            {v.redline && <span className="tag warn">红线</span>}
            {v.status === "revoked" ? <span className="tag">已撤销</span> : <span className={`tag ${v.ban_active ? "warn" : ""}`}>{penaltyText(v)}</span>}
            {v.appeal && <span className={`tag ${v.appeal.overdue ? "warn" : ""}`}>{v.appeal.overdue ? "申诉已逾期" : APPEAL_STATUS[v.appeal.status]}</span>}
          </span>
        </div>
        <small>作者 @{v.display_name ?? v.login_name}（{v.login_name}）· 有效违规 {v.user_active_count} 次 · {fmtTime(v.created_at)} 由 {v.created_by_login ?? "—"} 记录</small>
        <p style={{ margin: 0 }}>{v.category_label}：{v.reason}</p>
        {v.revoke_reason && <small className="muted">{v.revoke_reason}</small>}
        {v.appeal && <p className="muted" style={{ margin: 0 }}>作者申诉（{fmtTime(v.appeal.created_at)}，{fmtTime(v.appeal.due_at)} 前回复）：{v.appeal.body_text}</p>}
        {v.appeal?.reply && <p style={{ margin: 0 }}>回复：{v.appeal.reply}</p>}
        {v.appeal?.status === "pending" && <div className="row">
          <button className="btn small primary" onClick={() => void decide(v, "overturned")}>申诉成立，撤销违规</button>
          <button className="btn small" onClick={() => void decide(v, "upheld")}>维持原处理</button>
        </div>}
      </article>
    ))}
  </section>;
}

/** 彻底删除二创：影片文件、评论、点赞、统计一起删除，无法恢复 */
function usePurgeFanwork(onDone: () => Promise<void>, setMsg: (m: { kind: "ok" | "error"; text: string }) => void) {
  const reauth = useReauth();
  return async (id: string, title: string) => {
    if (!confirm(`彻底删除二创《${title}》？\n影片文件、评论、点赞和数据会一起删除，无法恢复（已发放的积分不收回）。`)) return;
    const reason = prompt("删除原因（写入操作记录）：");
    if (!reason) return;
    try { await reauth(() => api("POST", `/admin/fanworks/${id}/purge`, { reason })); setMsg({ kind: "ok", text: "已彻底删除" }); await onDone(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
}

interface Sub { weekly_issue_id?: string | null; weekly_issue_no?: number | null; weekly_theme?: string | null; weekly_theme_desc?: string | null; weekly_status?: string | null; weekly_excluded_reason?: string | null; publication_status: string; content_version: number; published_revision_id: string | null; content_id: string; revision_id: string; revision_no: number; review_status: string; title: string; body_text: string; ai_declaration: string; edit_version: number; submitted_at: string | null; created_at: string; updated_at: string; duration_ms: number | null; width: number | null; height: number | null; author: string; login_name: string; user_status: string; user_created_at: string; series_title: string; media_version_id: string | null; upload_count: number; failed_jobs: number; latest_file: string | null; co_author: string | null; co_status: string | null; source_episodes: number[] | null; spoiler_upto: number | null; warning_tags: string[] | null }
const AI: Record<string, string> = { none: "未使用 AI", ai_assisted: "AI 辅助", ai_generated: "主要由 AI 生成", undeclared: "未声明" };
const REVIEW: Record<string, string> = { draft: "草稿（未送审）", submitted: "待审核", in_review: "审核中", approved: "已通过", changes_requested: "需修改", rejected: "未通过" };
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—");

interface FanReport { id: string; content_id: string; content_title: string; content_status: string; report_count: number; reason_code: string; detail_text: string; created_at: string }
const reportReasons: Record<string, string> = { infringement: "侵权", harassment: "人身攻击", spam: "垃圾内容", spoiler: "剧透", other: "其他" };

function FanReports() {
  const [items, setItems] = useState<FanReport[] | null>(null);
  const [message, setMessage] = useState("");
  const [violating, setViolating] = useState<{ content_id: string; title: string; report_id: string } | null>(null);
  const load = useCallback(async () => {
    try { setItems((await api<FanReport[]>("GET", "/admin/reports?kind=fan_work&status=open")).data); }
    catch (e) { setMessage(errorText(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function resolve(r: FanReport, hide: boolean) {
    const reason = prompt(hide ? "处理原因（确认后作品将下架）：" : "驳回原因：")?.trim();
    if (!reason) return;
    try {
      await api("POST", `/admin/reports/${r.id}/resolve?kind=fan_work`, { action: hide ? "hide_fan_work" : "dismiss", reason });
      setMessage(hide ? "举报已处理，作品已下架" : "已驳回举报");
      await load();
    } catch (e) { setMessage(errorText(e)); }
  }
  return <section className="stack">
    {message && <div className="alert" role="status">{message}</div>}
    <ViolationDialog target={violating} onClose={() => setViolating(null)} onDone={(t) => { setViolating(null); setMessage(t); void load(); }} />
    {items === null ? <p>正在加载…</p> : items.length === 0 ? <div className="empty">暂无待处理的二创举报</div> : items.map(r => <article key={r.id} className="card stack">
      <b>{r.content_title} {r.report_count >= 3 && <span className="tag warn">优先处理</span>}</b>
      <small>{r.report_count} 人举报 · {reportReasons[r.reason_code]} · {fmt(r.created_at)}</small>
      {r.detail_text && <p>{r.detail_text}</p>}
      <div className="row">{r.content_status === "published" && <Link className="btn small" to={`/posts/${r.content_id}`} target="_blank">查看作品</Link>}
        <button className="btn small danger" onClick={() => setViolating({ content_id: r.content_id, title: r.content_title, report_id: r.id })}>{r.content_status === "published" ? "下架并记违规" : "记违规"}</button>
        <button className="btn small" onClick={() => void resolve(r, true)}>{r.content_status === "published" ? "仅下架（不记违规）" : "确认处理举报"}</button>
        <button className="btn small" onClick={() => void resolve(r, false)}>驳回举报</button>
      </div>
    </article>)}
  </section>;
}

export function AdminSubmissions() {
  const { me } = useSession();
  const narrow = can(me, "fanwork.review_pending") && !can(me, "submission.review");
  const [status, setStatus] = useState("submitted");
  const [rows, setRows] = useState<Sub[] | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const load = useCallback(async () => {
    if (status === "reports" || status === "violations") return;
    try { setRows((await api<Sub[]>("GET", `/admin/submissions?status=${status}`)).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, [status]);
  useEffect(() => { setRows(null); void load(); }, [load]);
  const session = useCallback(async () => (await api<PlaybackSession>("POST", `/admin/revisions/${preview}/preview-sessions`)).data, [preview]);
  const purge = usePurgeFanwork(load, setMsg);
  const [violating, setViolating] = useState<{ content_id: string; title: string } | null>(null);
  const canViolate = can(me, "fanwork.moderate") || can(me, "submission.review");

  async function review(s: Sub, decision: "approved" | "changes_requested" | "rejected") {
    const reason = decision === "approved" ? prompt("给作者的话（可选）：", "审核通过，感谢投稿！") : prompt(decision === "changes_requested" ? "需要修改的地方：" : "未通过原因：");
    if (!reason) return;
    try {
      const r = await api<{ published: boolean }>("POST", `/admin/revisions/${s.revision_id}/reviews`, { decision, reason, expected_version: s.edit_version });
      setMsg({ kind: "ok", text: decision === "approved" ? (r.data.published ? "已通过并发布到“发现”" : "已通过（发布失败，请检查影片状态）") : "已通知作者" });
      setPreview(null);
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  async function weeklyExclude(s: Sub) {
    const reason = prompt(`「${s.title}」不符合第 ${s.weekly_issue_no} 期主题「${s.weekly_theme}」的原因（会通知作者，作品照常公开）：`);
    if (!reason?.trim()) return;
    try { await api("POST", `/admin/weekly/${s.weekly_issue_id}/exclusions`, { content_id: s.content_id, reason: reason.trim() }); setMsg({ kind: "ok", text: "已移出本期排名，并通知作者" }); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }
  async function weeklyRestore(s: Sub) {
    if (!confirm(`让「${s.title}」重新参加第 ${s.weekly_issue_no} 期排名？`)) return;
    try { await api("DELETE", `/admin/weekly/${s.weekly_issue_id}/exclusions/${s.content_id}`); setMsg({ kind: "ok", text: "已恢复参加本期" }); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  return (
    <div className="stack">
      <h1>二创审核</h1>
      <div className="row">
        {[["submitted", "待审核"], ["approved", "已通过"], ["changes_requested", "需修改"], ["rejected", "未通过"], ["draft", "草稿（未送审）"], ["all", "全部"], ["reports", "举报与下架"], ["violations", "违规与申诉"]].filter(([key]) => key === "violations" ? canViolate : key !== "reports" || can(me, "fanwork.moderate") || can(me, "community.moderate")).map(([k, v]) => (
          <button key={k} className={`btn small ${status === k ? "primary" : ""}`} onClick={() => { setPreview(null); setMsg(null); setStatus(k!); }}>{v}</button>
        ))}
      </div>
      {!narrow && (status === "draft" || status === "all") && <p className="muted" style={{ margin: 0 }}>草稿是会员已建立但还没送审的投稿，前台看不到。可在这里留意异常：大量上传、文件名奇怪、刚注册就频繁投稿的账号。需要处理时到“会员管理”停用或注销该账号。</p>}
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      {preview && <section className="card"><div className="row" style={{ justifyContent: "space-between" }}><b>预览</b><button className="btn small ghost" onClick={() => setPreview(null)}>关闭</button></div><Player key={preview} createSession={session} /></section>}
      <ViolationDialog target={violating} onClose={() => setViolating(null)} onDone={(t) => { setViolating(null); setPreview(null); setMsg({ kind: "ok", text: t }); void load(); }} />
      {status === "reports" ? <FanReports /> : status === "violations" ? <FanViolationsAdmin /> : !rows ? <p className="muted">正在加载…</p> : rows.length === 0 ? <div className="empty">暂无投稿</div> : rows.map((s) => (
        <div className="card stack" key={s.revision_id}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <b>{s.title}{(status === "all") && <span className="tag" style={{ marginLeft: 6 }}>{REVIEW[s.review_status] ?? s.review_status}</span>}</b>
            <small>@{s.author}{!narrow && `（${s.login_name}）`}{s.co_author && <> × @{s.co_author}{s.co_status !== "accepted" && `（${s.co_status === "pending" ? "待接受" : "已拒绝"}）`}</>}· {s.submitted_at ? `送审 ${fmt(s.submitted_at)}` : `更新 ${fmt(s.updated_at)}`}{!narrow && s.user_status !== "active" && <span className="tag warn" style={{ marginLeft: 4 }}>{s.user_status === "deleted" ? "账号已注销" : "账号已停用"}</span>}</small>
          </div>
          <small>原作：{s.series_title}{s.source_episodes?.length ? ` ${episodeRangeText(s.source_episodes)}` : s.source_episodes ? " · 未使用正片画面" : " · 未填集数"} · {s.media_version_id ? `${s.width}×${s.height} · ${Math.round((s.duration_ms ?? 0) / 1000)} 秒` : "未选定影片"}{s.media_version_id && Math.min(s.width ?? 0, s.height ?? 0) < FAN_MIN_SHORT_SIDE && <span className="err">（低于 720p）</span>} · {AI[s.ai_declaration]}</small>
          <div className="row" style={{ gap: 4 }}>
            {s.spoiler_upto ? <span className="tag warn">剧透到第 {s.spoiler_upto} 集</span> : <span className="tag">不含剧透</span>}
            {s.warning_tags === null ? <span className="tag">未填警告标签</span> : s.warning_tags.length === 0 ? <span className="tag">无需警告</span> : s.warning_tags.map((t) => <span key={t} className="tag">{FAN_WARNING_LABEL[t] ?? t}</span>)}
          </div>
          {!narrow && <small className="muted">建立 {fmt(s.created_at)} · 作者注册于 {fmt(s.user_created_at)} · 上传 {s.upload_count} 次{s.failed_jobs > 0 && <span className="err">（{s.failed_jobs} 次处理失败）</span>}{s.latest_file && <> · 最近文件：<span className="mono">{s.latest_file}</span></>}</small>}
          {s.weekly_issue_id && (
            <div className="weekly-theme-check" style={{ border: "1px solid var(--line, #444)", borderRadius: 8, padding: "6px 10px" }}>
              <small><b>报名每周必看第 {s.weekly_issue_no} 期 · 主题：{s.weekly_theme || "不限主题"}</b>{s.weekly_status !== "planned" && <span className="muted">（已结算）</span>}</small>
              {s.weekly_theme_desc && <small className="muted" style={{ display: "block" }}>主题说明：{s.weekly_theme_desc}</small>}
              {s.weekly_excluded_reason
                ? <small className="err" style={{ display: "block" }}>已移出本期排名：{s.weekly_excluded_reason}{s.weekly_status === "planned" && <> <button className="btn small ghost" onClick={() => void weeklyRestore(s)}>恢复参加</button></>}</small>
                : s.weekly_status === "planned" && <div className="row" style={{ gap: 6, marginTop: 4 }}><small className="muted">审核时请一并判断是否切题</small><button className="btn small" onClick={() => void weeklyExclude(s)}>不符主题，移出本期</button></div>}
            </div>
          )}
          {s.body_text && <p style={{ margin: 0 }}>{s.body_text}</p>}
          <div className="row">
            {s.media_version_id && <button className="btn small" onClick={() => setPreview(s.revision_id)}>预览影片</button>}
            {status === "submitted" && <>
              <button className="btn small primary" onClick={() => review(s, "approved")}>通过并发布</button>
              <button className="btn small" onClick={() => review(s, "changes_requested")}>要求修改</button>
              <button className="btn small danger" onClick={() => review(s, "rejected")}>不通过</button>
            </>}
            {s.publication_status === "suspended" && <span className="tag warn">已下架</span>}
            {s.publication_status === "published" && s.revision_id === s.published_revision_id && can(me, "fanwork.moderate") && <button className="btn small danger" onClick={async () => {
              const reason = prompt(`下架《${s.title}》的原因：`)?.trim();
              if (!reason) return;
              try { await api("POST", `/admin/contents/${s.content_id}/suspensions`, { reason, expected_version: s.content_version }); setPreview(null); setMsg({ kind: "ok", text: "作品已下架" }); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
            }}>下架作品</button>}
            {status === "approved" && s.publication_status === "published" && <Link className="btn small ghost" to={`/posts/${s.content_id}`}>查看前台</Link>}
            {canViolate && s.review_status !== "draft" && <button className="btn small ghost danger" onClick={() => { setViolating({ content_id: s.content_id, title: s.title }); window.scrollTo({ top: 0, behavior: "smooth" }); }}>记违规</button>}
            {!narrow && <button className="btn small ghost danger" onClick={() => void purge(s.content_id, s.title)}>彻底删除</button>}
          </div>
        </div>
      ))}
    </div>
  );
}

interface Kpi { content_id: string; title: string; author: string; views: number; likes: number; comments: number; shares: number; follows: number; score: number; awarded_points: number; tiers_reached: number; next_tier: { score: number; points: number } | null; featured: boolean; published_at: string }

export function AdminFanKpi() {
  const [d, setD] = useState<{ weights: Record<string, number>; tiers: Array<{ score: number; points: number }>; items: Kpi[] } | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setD((await api<NonNullable<typeof d>>("GET", "/admin/fanworks/kpi")).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const purge = usePurgeFanwork(load, setMsg);
  if (!d) return <p className="muted">{msg?.text ?? "正在加载…"}</p>;
  const w = d.weights;
  return (
    <div className="stack">
      <h1>二创数据与 KPI</h1>
      <p className="muted">
        热度分 = 观看 × {w.views} + 点赞 × {w.likes} + 评论 × {w.comments} + 分享 × {w.shares} + 带来追剧 × {w.follows}。观看与分享按每位观众每天计一次。
        达标档位：{d.tiers.map((t) => `${t.score} 分奖 ${t.points} 积分`).join("、") || "未设置"}（每档每件作品只奖励一次，系统每 5 分钟自动结算）。权重和档位可在“站点设置”调整。
      </p>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      <div className="row"><button className="btn small" onClick={async () => { const r = await api<{ awarded: number }>("POST", "/admin/fanworks/kpi/run"); setMsg({ kind: "ok", text: `已结算，新增 ${r.data.awarded} 笔奖励` }); await load(); }}>立即结算奖励</button></div>
      {d.items.length === 0 ? <div className="empty">还没有已发布的二创</div> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>作品</th><th>观看</th><th>点赞</th><th>评论</th><th>分享</th><th>追剧</th><th>热度分</th><th>已奖积分</th><th>首页</th><th>管理</th></tr></thead>
            <tbody>
              {d.items.map((k) => (
                <tr key={k.content_id}>
                  <td><Link to={`/posts/${k.content_id}`}>{k.title}</Link><br /><small>@{k.author}</small></td>
                  <td>{k.views}</td><td>{k.likes}</td><td>{k.comments}</td><td>{k.shares}</td><td>{k.follows}</td>
                  <td><b>{k.score}</b>{k.next_tier && <><br /><small>下一档 {k.next_tier.score}</small></>}</td>
                  <td>{k.awarded_points}</td>
                  <td>
                    <button className={`btn small ${k.featured ? "primary" : ""}`} onClick={async () => {
                      const reason = prompt(k.featured ? "取消首页精选的原因：" : "推上首页精选的理由：", k.featured ? "调整推荐" : "优秀二创");
                      if (!reason) return;
                      try { await api("POST", `/admin/contents/${k.content_id}/feature`, { featured: !k.featured, reason }); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
                    }}>{k.featured ? "已精选" : "推上首页"}</button>
                  </td>
                  <td><button className="btn small ghost danger" onClick={() => void purge(k.content_id, k.title)}>彻底删除</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
