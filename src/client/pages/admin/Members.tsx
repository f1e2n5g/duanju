import { memberLevels } from "../../../shared/member-levels";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, errorText } from "../../api";
import type { ErrorCode } from "../../../shared/errors";
import { can, useSession } from "../../session";
import { useReauth } from "./Reauth";
import { Link, useSearchParams } from "react-router";
import { EVENT_LABEL, FAIL_LABEL, fmtTime, place, type LoginEventItem } from "./LoginEvents";
import { Avatar } from "../../components/Avatar";

interface Member {
  id: string;
  login_name: string;
  display_name: string | null;
  email: string | null;
  email_verified: boolean;
  status: "active" | "suspended" | "deleted";
  registered_via: string;
  is_demo: boolean;
  is_staff: boolean;
  muted_until: string | null;
  created_at: string;
  last_seen_at: string | null;
  points: number;
  watch_minutes: number;
  completed_count: number;
  best_streak: number;
  last_ip: string | null;
  providers: string[];
  douyin_status: string | null;
  fanworks_published: number;
  admin_note: string | null;
}
interface IpRecords {
  ips: Array<{ ip: string; country: string | null; city: string | null; as_org: string | null; first_seen_at: string; last_seen_at: string; hits: number; other_accounts: number }>;
  login_events: LoginEventItem[];
  sessions: Array<{ id: string; device_summary: string; created_ip: string | null; last_ip: string | null; created_at: string; last_seen_at: string }>;
}
interface Detail {
  ip_records: IpRecords | null;
  user: Member;
  stats: { checkins: number; comments: number; submissions: number; published_submissions: number; likes: number; active_sessions: number };
  following: string[];
  points_ledger: Array<{ id: string; delta: number; label: string; reason: string | null; created_at: string }>;
  oauth_accounts: Array<{ provider: string; display_name: string; created_at: string; last_login_at: string | null }>;
  douyin: { url: string; handle: string; status: string } | null;
  identity_id: string | null;
  avatar_url: string | null;
  avatar_kind: "default" | "template" | "upload";
}
interface Stats {
  overview: Record<string, number>;
  by_registration: Array<{ key: string; n: number }>;
  by_provider: Array<{ key: string; n: number }>;
  douyin: Array<{ key: string; n: number }>;
  daily_new_30d: Array<{ day: string; n: number }>;
}

const STATUS: Record<string, string> = { active: "正常", suspended: "已停用", deleted: "已注销" };
const VIA: Record<string, string> = { invitation: "邀请", open: "开放注册", email_verified: "邮箱注册", bootstrap: "站主初始化", open_registration: "开放注册", invite_code: "邀请码", invite_link: "邀请链接", oauth_google: "Google 注册", oauth_line: "LINE 注册", oauth_discord: "Discord 注册" };
const PROVIDER: Record<string, string> = { google: "Google", line: "LINE", discord: "Discord" };
const DOUYIN: Record<string, string> = { verified: "抖音已认证", pending: "抖音待审核", unverified: "抖音未申请", rejected: "抖音未通过" };
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "—");
const fmtDate = (s: string | null) => (s ? new Date(s).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—");

/** 筛选条件（与后端 services/member-filter.ts 对应） */
const EMPTY_FILTER = { q: "", status: "", role: "", via: "", email: "", provider: "", douyin: "", active: "", created_from: "", created_to: "", min_points: "", fanworks: "", muted: "", noted: "", sort: "created" };
type Filter = typeof EMPTY_FILTER;
const FILTER_KEYS = Object.keys(EMPTY_FILTER) as Array<keyof Filter>;

function toParams(f: Filter, extra: Record<string, string> = {}) {
  const p = new URLSearchParams();
  for (const k of FILTER_KEYS) if (f[k] && !(k === "sort" && f[k] === "created")) p.set(k, f[k]);
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

export function AdminMembers() {
  const { me } = useSession();
  const reauth = useReauth();
  const [params, setParams] = useSearchParams();
  // 筛选条件放在网址上：可以收藏、分享、返回后保留
  const filter: Filter = useMemo(() => {
    const f = { ...EMPTY_FILTER };
    for (const k of FILTER_KEYS) { const v = params.get(k); if (v != null) f[k] = v; }
    return f;
  }, [params]);
  const [draft, setDraft] = useState<Filter>(filter);
  useEffect(() => setDraft(filter), [filter]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [showMore, setShowMore] = useState(false);
  const [data, setData] = useState<{ items: Member[]; total: number; page_size: number } | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<Detail | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const canSuspend = !!me && can(me, "user.suspend");
  const canPoints = !!me && can(me, "points.adjust.approve");
  const isOwnerMe = !!me?.staff?.roles.some((r) => r.role_key === "owner");
  const canDelete = !!me && can(me, "user.delete");
  const fullData = !!me && me.staff?.permissions["user.read"]?.mode === "all";

  const apply = (f: Filter) => { setPage(1); setSelected(new Set()); setParams(toParams(f), { replace: true }); };
  const load = useCallback(async () => {
    try {
      setData((await api<{ items: Member[]; total: number; page_size: number }>("GET", `/admin/users?${toParams(filter, { page: String(page), page_size: String(pageSize) })}`)).data);
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }, [filter, page, pageSize]);
  const loadStats = useCallback(async () => {
    try { setStats((await api<Stats>("GET", "/admin/users/stats")).data); } catch { /* 统计失败不影响列表 */ }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadStats(); }, [loadStats]);

  const open = async (id: string) => {
    try { setDetail((await api<Detail>("GET", `/admin/users/${id}`)).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  // 从“工作人员”页点“资料”跳过来：直接打开该账号的详情
  const openParam = params.get("open");
  useEffect(() => {
    if (!openParam) return;
    void open(openParam);
    const p = new URLSearchParams(params);
    p.delete("open");
    setParams(p, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openParam]);
  const after = async (text: string, id?: string) => {
    setMsg({ kind: "ok", text });
    await Promise.all([load(), loadStats(), id ? open(id) : Promise.resolve()]);
  };

  async function setUserStatus(m: Member, next: "active" | "suspended") {
    const reason = prompt(next === "suspended" ? `停用「${m.login_name}」的原因（停用后立即退出登录、无法再登录）：` : `恢复「${m.login_name}」的原因：`);
    if (!reason) return;
    try { await api("POST", `/admin/users/${m.id}/status`, { status: next, reason }); await after(next === "suspended" ? "已停用该会员" : "已恢复该会员", m.id); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }
  async function adjustPoints(m: Member) {
    const raw = prompt(`调整「${m.login_name}」的积分（当前 ${m.points}）。输入正数为增加，负数为扣除：`);
    if (!raw) return;
    const delta = Number(raw);
    if (!Number.isInteger(delta) || delta === 0) return setMsg({ kind: "error", text: "请输入非 0 的整数" });
    const reason = prompt("调整原因（会记录在积分明细与审计中）：");
    if (!reason) return;
    try { await reauth(() => api("POST", `/admin/users/${m.id}/points`, { delta, reason })); await after(`已${delta > 0 ? "增加" : "扣除"} ${Math.abs(delta)} 积分`, m.id); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }
  async function deleteUser(m: Member) {
    const confirmName = prompt(`注销后会删除该会员的登录名、邮箱、密码、追剧与观看进度，账号无法再登录，且无法恢复。\n积分流水与审计记录会以匿名编号保留。\n\n请输入登录名「${m.login_name}」确认：`);
    if (confirmName == null) return;
    if (confirmName !== m.login_name) return setMsg({ kind: "error", text: "登录名不一致，已取消" });
    const reason = prompt("注销原因：");
    if (!reason) return;
    try { await reauth(() => api("POST", `/admin/users/${m.id}/deletion`, { confirm_login_name: confirmName, reason })); await after("已注销该会员", m.id); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }
  async function revokeSessions(m: Member) {
    if (!confirm(`让「${m.login_name}」在所有设备上退出登录？（账号不会被停用，可以重新登录）`)) return;
    try { const r = await api<{ revoked: number }>("POST", `/admin/users/${m.id}/sessions/revoke`); await after(`已退出 ${r.data.revoked} 个设备`, m.id); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }
  async function resetAvatar(m: Member) {
    const reason = prompt(`把「${m.display_name ?? m.login_name}」的头像重置为默认（昵称首字）？会员会收到站内通知。

请填写原因（会发给会员）：`, "头像内容违反社区规范");
    if (!reason) return;
    try { await api("POST", `/admin/users/${m.id}/avatar/reset`, { reason }); await after("头像已重置", m.id); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }
  async function saveNote(m: Member, note: string) {
    try { await api("PUT", `/admin/users/${m.id}/note`, { note }); await after("备注已保存", m.id); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  async function bulk(action: "suspend" | "activate" | "points") {
    const ids = [...selected];
    if (!ids.length) return;
    let delta: number | undefined;
    if (action === "points") {
      const raw = prompt(`给选中的 ${ids.length} 位会员调整积分。输入正数为发放，负数为扣除：`);
      if (!raw) return;
      delta = Number(raw);
      if (!Number.isInteger(delta) || delta === 0) return setMsg({ kind: "error", text: "请输入非 0 的整数" });
    } else if (!confirm(`${action === "suspend" ? "停用" : "恢复"}选中的 ${ids.length} 位会员？${action === "suspend" ? "停用后立即退出登录。" : ""}工作人员与已注销账号会自动跳过。`)) return;
    const reason = prompt("原因（会写入审计记录）：");
    if (!reason) return;
    setBusy(true);
    try {
      const r = await reauth(() => api<{ done: number; skipped: Array<{ id: string; reason: string }> }>("POST", "/admin/users/bulk", { ids, action, delta, reason }));
      const SKIP: Record<string, string> = { staff: "工作人员", deleted: "已注销", unchanged: "状态未变", insufficient_points: "积分不足", not_found: "找不到" };
      const sk = r.data.skipped.length ? `，跳过 ${r.data.skipped.length} 位（${[...new Set(r.data.skipped.map((s) => SKIP[s.reason] ?? s.reason))].join("、")}）` : "";
      setSelected(new Set());
      await after(`已处理 ${r.data.done} 位${sk}`);
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
  }

  async function exportCsv() {
    setBusy(true);
    try {
      const blob = await reauth(async () => {
        const res = await fetch(`/api/v1/admin/users/export?${toParams(filter)}`, { credentials: "same-origin" });
        if (!res.ok) {
          const j = await res.json().catch(() => null);
          throw new ApiError((j?.error?.code ?? "INTERNAL_ERROR") as ErrorCode, j?.error?.message ?? "汇出失败", res.status, j?.error?.details);
        }
        return { blob: await res.blob(), rows: res.headers.get("X-Export-Rows") ?? "?", name: /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? "members.csv" };
      });
      const url = URL.createObjectURL(blob.blob);
      const a = document.createElement("a");
      a.href = url; a.download = blob.name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setMsg({ kind: "ok", text: `已汇出 ${blob.rows} 位会员（CSV，可用 Excel 打开）` });
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
  }

  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;
  const pageIds = data?.items.filter((m) => !m.is_staff && m.status !== "deleted").map((m) => m.id) ?? [];
  const allChecked = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  const activeFilters = FILTER_KEYS.filter((k) => k !== "sort" && filter[k]).length;
  const set = (k: keyof Filter, v: string) => setDraft({ ...draft, [k]: v });
  const quick = (patch: Partial<Filter>) => apply({ ...EMPTY_FILTER, ...patch });

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h1 style={{ margin: 0 }}>会员管理</h1>
        {fullData && <button className="btn" disabled={busy} onClick={() => void exportCsv()}>汇出 CSV{activeFilters ? "（按当前筛选）" : ""}</button>}
      </div>

      {stats && <StatsPanel s={stats} onPick={quick} />}

      <form className="card stack member-filter-card" onSubmit={(e) => { e.preventDefault(); apply(draft); }}>
        <div className="row member-filters">
          <input placeholder={fullData ? "搜索登录名 / 昵称 / 邮箱 / 会员编号 / IP" : "搜索登录名 / 昵称 / 邮箱 / 会员编号"} value={draft.q} onChange={(e) => set("q", e.target.value)} aria-label="搜索会员" />
          <select value={draft.status} onChange={(e) => set("status", e.target.value)} aria-label="状态">
            <option value="">全部状态</option><option value="active">正常</option><option value="suspended">已停用</option><option value="deleted">已注销</option>
          </select>
          <select value={draft.sort} onChange={(e) => set("sort", e.target.value)} aria-label="排序">
            <option value="created">最新注册</option><option value="created_asc">最早注册</option><option value="active">最近活跃</option><option value="points">积分最多</option>
            <option value="watch">观看最久</option><option value="completed">看完集数最多</option><option value="streak">连签最长</option><option value="fanworks">二创最多</option><option value="name">登录名 A→Z</option>
          </select>
          <button className="btn primary">筛选</button>
          <button type="button" className="btn ghost" onClick={() => setShowMore(!showMore)}>{showMore ? "收起条件" : `更多条件${activeFilters ? `（已用 ${activeFilters}）` : ""}`}</button>
          {activeFilters > 0 && <button type="button" className="btn ghost" onClick={() => apply(EMPTY_FILTER)}>清除</button>}
        </div>
        {showMore && (
          <div className="filter-grid">
            <label>身份<select value={draft.role} onChange={(e) => set("role", e.target.value)}><option value="">全部</option><option value="member">只看会员</option><option value="staff">只看工作人员</option><option value="demo">演示账号</option></select></label>
            <label>注册方式<select value={draft.via} onChange={(e) => set("via", e.target.value)}><option value="">全部</option><option value="invitation">后台邀请</option><option value="invite_code">邀请码</option><option value="invite_link">邀请链接</option><option value="email_verified">邮箱注册</option><option value="open_registration">开放注册</option><option value="oauth">第三方登录（全部）</option><option value="oauth_google">Google</option><option value="oauth_line">LINE</option><option value="oauth_discord">Discord</option></select></label>
            <label>邮箱<select value={draft.email} onChange={(e) => set("email", e.target.value)}><option value="">全部</option><option value="verified">已验证</option><option value="none">未绑定</option></select></label>
            <label>第三方登录<select value={draft.provider} onChange={(e) => set("provider", e.target.value)}><option value="">全部</option><option value="any">已绑定任一</option><option value="none">都没绑定</option><option value="google">Google</option><option value="line">LINE</option><option value="discord">Discord</option></select></label>
            <label>抖音<select value={draft.douyin} onChange={(e) => set("douyin", e.target.value)}><option value="">全部</option><option value="any">已绑定</option><option value="verified">已认证</option><option value="pending">待审核</option><option value="none">未绑定</option></select></label>
            <label>活跃度<select value={draft.active} onChange={(e) => set("active", e.target.value)}><option value="">全部</option><option value="d1">24 小时内活跃</option><option value="d7">7 天内活跃</option><option value="d30">30 天内活跃</option><option value="idle30">30 天以上没来</option></select></label>
            <label>注册日期从<input type="date" value={draft.created_from} onChange={(e) => set("created_from", e.target.value)} /></label>
            <label>到<input type="date" value={draft.created_to} onChange={(e) => set("created_to", e.target.value)} /></label>
            <label>积分至少<input type="number" min={0} value={draft.min_points} onChange={(e) => set("min_points", e.target.value)} /></label>
            <div className="filter-checks">
              <span className="muted">只看：</span>
              <label><input type="checkbox" checked={draft.fanworks === "1"} onChange={(e) => set("fanworks", e.target.checked ? "1" : "")} />有公开二创</label>
              <label><input type="checkbox" checked={draft.muted === "1"} onChange={(e) => set("muted", e.target.checked ? "1" : "")} />禁言中</label>
              {fullData && <label><input type="checkbox" checked={draft.noted === "1"} onChange={(e) => set("noted", e.target.checked ? "1" : "")} />有备注</label>}
            </div>
          </div>
        )}
      </form>

      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}

      {selected.size > 0 && (
        <div className="card row bulk-bar" style={{ flexWrap: "wrap", gap: 8 }}>
          <b>已选 {selected.size} 位</b>
          {canPoints && <button className="btn small" disabled={busy} onClick={() => void bulk("points")}>批量调整积分</button>}
          {canSuspend && <button className="btn small" disabled={busy} onClick={() => void bulk("suspend")}>批量停用</button>}
          {canSuspend && <button className="btn small" disabled={busy} onClick={() => void bulk("activate")}>批量恢复</button>}
          <button className="btn small ghost" onClick={() => setSelected(new Set())}>取消选择</button>
        </div>
      )}

      {!data ? <p className="muted">正在加载…</p> : (
        <>
          <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
            <p className="muted" style={{ margin: 0 }}>符合条件 {data.total} 位{activeFilters ? "" : "（含工作人员账号；工作人员请到“工作人员”页面管理）"}</p>
            <label className="muted small page-size">每页
              <select value={pageSize} onChange={(e) => { setPage(1); setPageSize(Number(e.target.value)); }} style={{ marginLeft: 4 }}>
                <option value={20}>20</option><option value={50}>50</option><option value={100}>100</option>
              </select>
            </label>
          </div>
          <div className="table-wrap card">
            <table className="admin-table member-table">
              <colgroup>
                {(canSuspend || canPoints) && <col style={{ width: 44 }} />}
                <col /><col style={{ width: 80 }} /><col style={{ width: 200 }} /><col style={{ width: 110 }} /><col style={{ width: 120 }} /><col style={{ width: 160 }} />
              </colgroup>
              <thead>
                <tr>
                  {(canSuspend || canPoints) && <th className="col-check"><input type="checkbox" aria-label="全选本页" checked={allChecked} onChange={(e) => { const s = new Set(selected); for (const id of pageIds) e.target.checked ? s.add(id) : s.delete(id); setSelected(s); }} /></th>}
                  <th>会员</th><th className="num">积分</th><th>观看 / 互动</th><th>登录方式</th><th>注册</th><th>最近活跃</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((m) => (
                  <tr key={m.id} className="clickable" onClick={() => void open(m.id)}>
                    {(canSuspend || canPoints) && (
                      <td className="col-check" onClick={(e) => e.stopPropagation()}>
                        {!m.is_staff && m.status !== "deleted" && <input type="checkbox" aria-label={`选择 ${m.login_name}`} checked={selected.has(m.id)} onChange={(e) => { const s = new Set(selected); e.target.checked ? s.add(m.id) : s.delete(m.id); setSelected(s); }} />}
                      </td>
                    )}
                    <td className="cell-main">
                      <b title={m.display_name ?? m.login_name}>{m.display_name ?? m.login_name}</b>
                      <span className="sub" title={m.email ?? ""}>@{m.login_name}{m.email ? ` · ${m.email}` : ""}{m.email && !m.email_verified ? "（未验证）" : ""}</span>
                      {(m.is_staff || m.is_demo || m.admin_note || m.status !== "active" || (m.muted_until && new Date(m.muted_until) > new Date())) && (
                        <span className="tags">
                          {m.status !== "active" && <span className="tag warn">{STATUS[m.status]}</span>}
                          {m.muted_until && new Date(m.muted_until) > new Date() && <span className="tag warn">禁言中</span>}
                          {m.is_staff && <span className="tag accent">工作人员</span>}
                          {m.is_demo && <span className="tag">演示</span>}
                          {m.admin_note && <span className="tag" title={m.admin_note}>有备注</span>}
                        </span>
                      )}
                    </td>
                    <td className="num"><b>{m.points}</b></td>
                    <td>
                      <span className="mini-stats">
                        <span>观看 <b>{m.watch_minutes}</b> 分</span><span>看完 <b>{m.completed_count}</b> 集</span>
                        <span>连签 <b>{m.best_streak}</b> 天</span><span>二创 <b>{m.fanworks_published}</b> 件</span>
                      </span>
                    </td>
                    <td>
                      <span className="sub-wrap">{m.providers.length ? m.providers.map((p) => PROVIDER[p] ?? p).join("、") : <span className="muted">密码登录</span>}</span>
                      {m.douyin_status && <span className={`sub ${m.douyin_status === "verified" ? "ok-text" : ""}`}>{DOUYIN[m.douyin_status]}</span>}
                    </td>
                    <td className="nowrap">{fmtDate(m.created_at)}<span className="sub">{VIA[m.registered_via] ?? m.registered_via}</span></td>
                    <td className="nowrap">{fmt(m.last_seen_at)}{m.last_ip && <span className="sub mono">{m.last_ip}</span>}</td>
                  </tr>
                ))}
                {data.items.length === 0 && <tr><td colSpan={7} className="muted">没有符合条件的会员</td></tr>}
              </tbody>
            </table>
          </div>
          {pages > 1 && (
            <div className="row">
              <button className="btn small" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
              <span className="muted">第 {page} / {pages} 页</span>
              <button className="btn small" disabled={page >= pages} onClick={() => setPage(page + 1)}>下一页</button>
            </div>
          )}
        </>
      )}

      {detail && (
        <div className="sheet-backdrop" onClick={() => setDetail(null)}>
          <div className="sheet member-sheet" role="dialog" aria-label="会员详情" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head">
              <Avatar name={detail.user.display_name ?? detail.user.login_name} src={detail.avatar_url} size={32} />
              <b>{detail.user.display_name ?? detail.user.login_name}</b>
              <span className={`tag ${detail.user.status === "active" ? "" : "warn"}`}>{STATUS[detail.user.status]}</span>
              {detail.identity_id && detail.user.status !== "deleted" && <Link className="btn small ghost" to={`/u/${detail.identity_id}`} target="_blank">个人页</Link>}
              <button className="btn small ghost" onClick={() => setDetail(null)}>关闭</button>
            </div>
            <dl className="kv">
              <dt>登录名</dt><dd>{detail.user.login_name}</dd>
              <dt>会员编号</dt><dd className="mono">{detail.user.id}</dd>
              <dt>邮箱</dt><dd>{detail.user.email ? `${detail.user.email}${detail.user.email_verified ? "（已验证）" : ""}` : "未绑定"}</dd>
              <dt>注册方式</dt><dd>{VIA[detail.user.registered_via] ?? detail.user.registered_via}</dd>
              <dt>第三方登录</dt><dd>{detail.oauth_accounts.length ? detail.oauth_accounts.map((o) => `${PROVIDER[o.provider] ?? o.provider}${o.display_name ? `（${o.display_name}）` : ""}`).join("、") : "无"}</dd>
              <dt>头像</dt><dd>{detail.avatar_kind === "default" ? "默认（昵称首字）" : detail.avatar_kind === "template" ? "表情模板" : "自己上传"}{detail.avatar_kind !== "default" && (can(me, "community.moderate") || can(me, "user.suspend")) && <> · <button type="button" className="btn small ghost" onClick={() => resetAvatar(detail.user)}>重置头像</button></>}</dd>
              <dt>抖音</dt><dd>{detail.douyin ? <><a href={detail.douyin.url} target="_blank" rel="noopener noreferrer nofollow">{detail.douyin.handle || detail.douyin.url}</a> · {DOUYIN[detail.douyin.status] ?? detail.douyin.status}</> : "未绑定"}</dd>
              <dt>注册时间</dt><dd>{fmt(detail.user.created_at)}</dd>
              <dt>最近活跃</dt><dd>{fmt(detail.user.last_seen_at)}</dd>
              <dt>禁言</dt><dd>{detail.user.muted_until ? `至 ${fmt(detail.user.muted_until)}` : "无"}</dd>
            </dl>
            {can(me,"settings.community") && <AchievementEditor key={detail.user.id} id={detail.user.id}/>}
            {fullData && <NoteEditor key={detail.user.id} initial={detail.user.admin_note ?? ""} onSave={(n) => void saveNote(detail.user, n)} />}
            <div className="stat-grid">
              <div><b>{detail.user.points}</b><span>积分</span></div>
              <div><b>{detail.user.watch_minutes}</b><span>观看分钟</span></div>
              <div><b>{detail.user.completed_count}</b><span>看完集数</span></div>
              <div><b>{detail.stats.checkins}</b><span>签到次数</span></div>
              <div><b>{detail.user.best_streak}</b><span>最长连签</span></div>
              <div><b>{detail.stats.comments}</b><span>评论</span></div>
              <div><b>{detail.stats.likes}</b><span>点赞</span></div>
              <div><b>{detail.stats.published_submissions}/{detail.stats.submissions}</b><span>二创（公开/全部）</span></div>
              <div><b>{detail.stats.active_sessions}</b><span>登录设备</span></div>
            </div>
            <p className="muted">追剧：{detail.following.length ? detail.following.join("、") : "无"}</p>
            <h3>积分明细（最近 30 条）</h3>
            {detail.points_ledger.length === 0 ? <p className="muted">暂无积分记录</p> : (
              <ul className="list">
                {detail.points_ledger.map((l) => (
                  <li key={l.id}><span>{l.label}{l.reason ? ` · ${l.reason}` : ""}<small className="muted"> {fmt(l.created_at)}</small></span><b className={l.delta > 0 ? "met" : "unmet"}>{l.delta > 0 ? `+${l.delta}` : l.delta}</b></li>
                ))}
              </ul>
            )}
            {detail.ip_records && (
              <>
                <h3>使用过的 IP（{detail.ip_records.ips.length}）</h3>
                {detail.ip_records.ips.length === 0 ? <p className="muted">暂无记录（IP 记录从 2026-11-20 开始）</p> : (
                  <div className="table-wrap">
                    <table>
                      <thead><tr><th>IP</th><th>来源</th><th>首次</th><th>最近</th><th>共用账号</th></tr></thead>
                      <tbody>
                        {detail.ip_records.ips.map((r) => (
                          <tr key={r.ip}>
                            <td className="mono"><Link to={`/admin/login-events?ip=${encodeURIComponent(r.ip)}`}>{r.ip}</Link></td>
                            <td>{place(r)}</td>
                            <td>{fmtTime(r.first_seen_at)}</td>
                            <td>{fmtTime(r.last_seen_at)}</td>
                            <td>{r.other_accounts > 0 ? <Link to={`/admin/members?q=${encodeURIComponent(r.ip)}`} onClick={() => setDetail(null)}><span className="tag warn">另有 {r.other_accounts} 个</span></Link> : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {detail.ip_records.sessions.length > 0 && (
                  <>
                    <h3>目前登录中的设备</h3>
                    <ul className="list">
                      {detail.ip_records.sessions.map((s) => (
                        <li key={s.id}><span>{s.device_summary || "未知设备"} <small className="muted mono">{s.last_ip ?? "—"}</small></span><small className="muted">登录 {fmtTime(s.created_at)} · 最近 {fmtTime(s.last_seen_at)}</small></li>
                      ))}
                    </ul>
                  </>
                )}
                <h3>登录记录（最近 50 条）</h3>
                {detail.ip_records.login_events.length === 0 ? <p className="muted">暂无记录</p> : (
                  <ul className="list">
                    {detail.ip_records.login_events.map((e) => (
                      <li key={e.id}>
                        <span><span className={`tag ${e.event === "login_failed" ? "warn" : ""}`}>{EVENT_LABEL[e.event] ?? e.event}</span>{e.failure_reason ? ` ${FAIL_LABEL[e.failure_reason] ?? e.failure_reason}` : ""} <small className="mono">{e.ip}</small> <small className="muted">{place(e)} · {e.device_summary}</small></span>
                        <small className="muted">{fmtTime(e.created_at)}</small>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {!detail.user.is_staff && detail.user.status !== "deleted" && (
              <div className="row" style={{ marginTop: 12, flexWrap: "wrap" }}>
                {canPoints && <button className="btn" onClick={() => void adjustPoints(detail.user)}>调整积分</button>}
                {canSuspend && detail.stats.active_sessions > 0 && <button className="btn" onClick={() => void revokeSessions(detail.user)}>退出所有设备</button>}
                {canSuspend && (detail.user.status === "active"
                  ? <button className="btn" onClick={() => void setUserStatus(detail.user, "suspended")}>停用账号</button>
                  : <button className="btn" onClick={() => void setUserStatus(detail.user, "active")}>恢复账号</button>)}
                {can(me, "staff.invite") && detail.user.status === "active" && !detail.user.is_demo && (
                  <Link className="btn" to={`/admin/staff?promote=${encodeURIComponent(detail.user.id)}&q=${encodeURIComponent(detail.user.login_name)}`}>提升为工作人员</Link>
                )}
                {canDelete && <button className="btn danger" onClick={() => void deleteUser(detail.user)}>注销（删除）会员</button>}
              </div>
            )}
            {detail.user.is_staff && detail.user.status !== "deleted" && (
              detail.user.id === me?.user_id ? (
                <div style={{ marginTop: 12 }}>
                  {canPoints && isOwnerMe && <button className="btn" onClick={() => void adjustPoints(detail.user)}>调整积分</button>}
                  <p className="muted">这是你自己的账号{isOwnerMe ? "：站主可以调整自己的积分（会记录在审计中），但不能停用自己。" : "，不能在这里调整积分或停用。"}</p>
                </div>
              ) : (
                <>
                  <div className="row" style={{ marginTop: 12, flexWrap: "wrap" }}>
                    {canPoints && <button className="btn" onClick={() => void adjustPoints(detail.user)}>调整积分</button>}
                    {canSuspend && detail.stats.active_sessions > 0 && <button className="btn" onClick={() => void revokeSessions(detail.user)}>退出所有设备</button>}
                    {canSuspend && (detail.user.status === "active"
                      ? <button className="btn" onClick={() => void setUserStatus(detail.user, "suspended")}>停用账号</button>
                      : <button className="btn" onClick={() => void setUserStatus(detail.user, "active")}>恢复账号</button>)}
                    <Link className="btn" to={`/admin/staff?q=${encodeURIComponent(detail.user.login_name)}`}>修改角色与权限</Link>
                  </div>
                  <p className="muted">这是工作人员账号。“停用账号”会让对方完全无法登录（包括前台）；只想暂停后台权限，请到工作人员页按“停用”。要注销账号，需先在工作人员页移除工作人员身份。站主账号不能在这里停用。</p>
                </>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function NoteEditor({ initial, onSave }: { initial: string; onSave: (n: string) => void }) {
  const [v, setV] = useState(initial);
  return (
    <div className="field" style={{ marginBottom: 12 }}>
      <label htmlFor="admin-note">内部备注（会员看不到）</label>
      <textarea id="admin-note" rows={2} maxLength={500} value={v} onChange={(e) => setV(e.target.value)} placeholder="例如：活动联系人、曾被举报…" />
      {v !== initial && <div className="row"><button className="btn small primary" onClick={() => onSave(v)}>保存备注</button><button className="btn small ghost" onClick={() => setV(initial)}>取消</button></div>}
    </div>
  );
}

/** 统计面板：数字卡片可点击，直接套用对应筛选 */
function StatsPanel({ s, onPick }: { s: Stats; onPick: (f: Partial<Filter>) => void }) {
  const o = s.overview;
  const max = Math.max(1, ...s.daily_new_30d.map((d) => d.n));
  const cards: Array<[string, number, Partial<Filter> | null]> = [
    ["会员总数", o.total ?? 0, {}],
    ["今日新增", o.new_today ?? 0, null],
    ["7 天新增", o.new_7d ?? 0, null],
    ["30 天新增", o.new_30d ?? 0, null],
    ["24 小时活跃", o.active_1d ?? 0, { active: "d1" }],
    ["7 天活跃", o.active_7d ?? 0, { active: "d7" }],
    ["30 天活跃", o.active_30d ?? 0, { active: "d30" }],
    ["邮箱已验证", o.email_verified ?? 0, { email: "verified" }],
    ["有公开二创", o.creators ?? 0, { fanworks: "1" }],
    ["已停用", o.suspended ?? 0, { status: "suspended" }],
    ["禁言中", o.muted ?? 0, { muted: "1" }],
    ["积分总存量", o.points_total ?? 0, null],
  ];
  return (
    <section className="card stack">
      <div className="member-stats">
        {cards.map(([label, n, f]) => (
          f ? <button key={label} type="button" className="member-stat clickable" onClick={() => onPick(f)}><b>{n}</b><span>{label}</span></button>
            : <div key={label} className="member-stat"><b>{n}</b><span>{label}</span></div>
        ))}
      </div>
      <div>
        <div className="muted small">最近 30 天每日新注册（北京时间）</div>
        <div className="mini-bars" role="img" aria-label="最近 30 天每日新注册">
          {s.daily_new_30d.map((d) => (
            <span key={d.day} title={`${d.day}：${d.n} 位`} style={{ height: `${Math.max(2, (d.n / max) * 100)}%` }} />
          ))}
        </div>
      </div>
      <div className="row small" style={{ flexWrap: "wrap", gap: 6 }}>
        <span className="muted">注册来源：</span>
        {s.by_registration.map((r) => <button key={r.key} type="button" className="tag clickable" onClick={() => onPick({ via: r.key })}>{VIA[r.key] ?? r.key} {r.n}</button>)}
      </div>
      {(s.by_provider.length > 0 || s.douyin.length > 0) && (
        <div className="row small" style={{ flexWrap: "wrap", gap: 6 }}>
          <span className="muted">已绑定：</span>
          {s.by_provider.map((r) => <button key={r.key} type="button" className="tag clickable" onClick={() => onPick({ provider: r.key })}>{PROVIDER[r.key] ?? r.key} {r.n}</button>)}
          {s.douyin.map((r) => <button key={r.key} type="button" className="tag clickable" onClick={() => onPick({ douyin: r.key })}>{DOUYIN[r.key] ?? r.key} {r.n}</button>)}
        </div>
      )}
    </section>
  );
}

function AchievementEditor({id}:{id:string}) {
  const reauth=useReauth();
  type Awards={staff_badge:boolean;level:number|null;badges:{id:string;name:string;cap:number;issued:number;held:number}[]};
  const path=`/admin/users/${id}/achievements`;
  const [data,setData]=useState<Awards|null>(null),[level,setLevel]=useState(0);
  const [name,setName]=useState(""),[cap,setCap]=useState(1),[file,setFile]=useState<File|null>(null);
  const [message,setMessage]=useState(""),[busy,setBusy]=useState(false);
  const refresh=useCallback(async()=>{const r=await api<Awards>("GET",path);setData(r.data);setLevel(r.data.level??0);},[path]);
  useEffect(()=>{void refresh().catch(e=>setMessage(errorText(e)));},[refresh]);
  async function save(body:Record<string,unknown>){
    setBusy(true);
    try{await reauth(()=>api("POST",path,body));await refresh();setMessage("已保存");}
    catch(e){setMessage(errorText(e));}finally{setBusy(false);}
  }
  return <section className="card stack"><b>会员等级与成就</b><label>等级 <select value={level} onChange={e=>setLevel(Number(e.target.value))}><option value={0}>按成长值自动计算</option>{memberLevels.map((_, i) => i + 1).map(n=><option value={n} key={n}>Lv.{n}</option>)}</select></label>
    <button className="btn" disabled={!data||busy} onClick={()=>void save({action:"level",level})}>保存等级</button>
    {data?.staff_badge && <p>守幕之星 · 按工作人员身份自动授予</p>}
    {data?.badges.map(b=><div className="row" key={b.id}>{b.name} · 已发 {b.issued}/{b.cap}<button className="btn" disabled={busy||(!b.held&&b.issued>=b.cap)} onClick={()=>void save({action:b.held?"revoke":"grant",badge:b.id})}>{b.held?"收回":"授予此会员"}</button></div>)}
    <details><summary>创建限量徽章</summary><div className="stack"><label>徽章名称 <input value={name} maxLength={32} onChange={e=>setName(e.target.value)}/></label><label>发放上限 <input type="number" min={1} max={100000} value={cap} onChange={e=>setCap(Number(e.target.value))}/></label><label>徽章图片（PNG 或 WebP，最多 100 KB）<input type="file" accept="image/png,image/webp" onChange={e=>setFile(e.target.files?.[0]??null)}/></label><button className="btn" disabled={busy||!name.trim()||!file||cap<1} onClick={()=>{if(!file)return;if(file.size>102400){setMessage("图片超过 100 KB");return;}const reader=new FileReader();reader.onload=()=>void save({action:"create",name,cap,image:reader.result});reader.readAsDataURL(file);}}>创建徽章</button></div></details>
    <span role="status">{message}</span></section>;
}

