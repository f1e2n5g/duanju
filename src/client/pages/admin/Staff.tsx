import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, errorText } from "../../api";
import { can, useSession } from "../../session";
import { useReauth } from "./Reauth";
import { GLOBAL_ONLY_ROLES, MODE_LABELS, PERMISSIONS, PERMISSION_GROUPS, ROLE_DUTIES, ROLE_KEYS, ROLE_LABELS, isGrantablePermission, roleMode, type GrantMode, type PermissionKey, type RoleKey } from "../../../shared/permissions";

const reviewTasks: Record<string,string> = {
  "content.review":"官方作品", "submission.review":"二创投稿", "community.post_approve":"帖子",
  "community.approve_comment":"评论", "novel.approve":"小说", "novel_chapter.approve":"小说章节",
  "novel_comment.approve":"小说评论", "social_link.verified":"账号认证",
};
interface RoleSpec { role_key: RoleKey; scope_mode: "all" | "series"; series_ids: string[] }
interface Grant { grant_id: string; permission_key: string; reason: string; granted_by_login: string | null; created_at: string; valid_until: string | null }
interface Member {
  approvals?: {total:number; month:number; tasks:Record<string,number>};
  membership_id: string; user_id: string; login_name: string; display_name: string; status: string; mfa_confirmed: boolean; email_verified: boolean; version: number; is_self: boolean;
  joined_at: string; removed_at: string | null; registered_at: string; last_login_at: string | null; last_seen_at: string | null; last_login_ip: string | null; roles: RoleSpec[]; grants: Grant[];
}
interface Candidate { user_id: string; login_name: string; display_name: string | null; registered_at: string; last_login_at: string | null; email_verified: boolean; promotable: boolean; blocked_reason: string | null }
interface Invitation { invitation_id: string; note: string; role_key: RoleKey; scope_mode: string; series_ids: string[]; status: string; expires_at: string; invited_by_login: string | null }
interface Series { id: string; title: string; slug: string }
type Tab = "members" | "promote" | "matrix" | "invites";

const STATUS_LABEL: Record<string, string> = { active: "在职", suspended: "已停用", removed: "已移除", open: "待接受", accepted: "已接受", revoked: "已撤销", expired: "已过期" };
const GLOBAL_ONLY: RoleKey[] = ["owner", "superadmin"];
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "—");
const permLabel = (k: string) => (PERMISSIONS as Record<string, { label: string }>)[k]?.label ?? k;

function RoleEditor({ value, onChange, series, allowed, single }: { value: RoleSpec[]; onChange: (v: RoleSpec[]) => void; series: Series[]; allowed: RoleKey[]; single?: boolean }) {
  const toggle = (k: RoleKey, on: boolean) => {
    const spec: RoleSpec = { role_key: k, scope_mode: GLOBAL_ONLY_ROLES.includes(k) ? "all" : "series", series_ids: [] };
    onChange(on ? (single ? [spec] : [...value, spec]) : value.filter((r) => r.role_key !== k));
  };
  const update = (k: RoleKey, patch: Partial<RoleSpec>) => onChange(value.map((r) => (r.role_key === k ? { ...r, ...patch } : r)));
  return (
    <div className="role-editor">
      {ROLE_KEYS.map((k) => {
        const r = value.find((x) => x.role_key === k);
        const disabled = !allowed.includes(k);
        return (
          <fieldset key={k} disabled={disabled} className={r ? "on" : ""}>
            <legend>
              <label><input type={single ? "radio" : "checkbox"} name={single ? "single-role" : undefined} checked={!!r} onChange={(e) => toggle(k, e.target.checked)} /> <b>{ROLE_LABELS[k]}</b></label>
            </legend>
            <small className="muted">{ROLE_DUTIES[k].summary}{disabled ? " · 你无权授予此角色" : ""}</small>
            {r && !GLOBAL_ONLY_ROLES.includes(k) && (
              <div className="stack" style={{ marginTop: 8 }}>
                <div className="checks">
                  <label><input type="radio" name={`scope-${k}`} checked={r.scope_mode === "all"} onChange={() => update(k, { scope_mode: "all", series_ids: [] })} />全站</label>
                  <label><input type="radio" name={`scope-${k}`} checked={r.scope_mode === "series"} onChange={() => update(k, { scope_mode: "series" })} />只负责指定作品</label>
                </div>
                {r.scope_mode === "series" && (
                  <div className="checks">
                    {series.length === 0 && <span className="muted">还没有作品，请先在“作品与集数”中建立。</span>}
                    {series.map((s) => (
                      <label key={s.id}><input type="checkbox" checked={r.series_ids.includes(s.id)} onChange={(e) => update(k, { series_ids: e.target.checked ? [...r.series_ids, s.id] : r.series_ids.filter((x) => x !== s.id) })} />{s.title}</label>
                    ))}
                  </div>
                )}
              </div>
            )}
          </fieldset>
        );
      })}
    </div>
  );
}

/** 权限责任表：角色职责 + 权限矩阵（与服务端同一份注册表） */
function PermissionMatrix({ highlight }: { highlight: RoleKey | null }) {
  const [focus, setFocus] = useState<RoleKey | null>(highlight);
  const cls = (m: GrantMode | undefined) => (!m ? "none" : m === "all" ? "all" : m === "addon" || m === "special" ? "addon" : m === "readonly" || m === "summary" || m === "own" || m === "request" ? "partial" : "scope");
  return (
    <div className="stack">
      <section className="card stack">
        <h2>角色职责</h2>
        <div className="duty-grid">
          {ROLE_KEYS.map((k) => (
            <button type="button" key={k} className={`duty-card ${focus === k ? "on" : ""}`} onClick={() => setFocus(focus === k ? null : k)}>
              <b>{ROLE_LABELS[k]}</b>
              <small className="muted">{ROLE_DUTIES[k].summary}</small>
              <span className="duty-list">
                {ROLE_DUTIES[k].duties.map((d) => <span key={d}>✓ {d}</span>)}
                {ROLE_DUTIES[k].not_allowed.map((d) => <span key={d} className="muted">— {d}</span>)}
              </span>
            </button>
          ))}
        </div>
        <p className="muted">点击角色卡片可在下方表格中突出显示该角色。</p>
      </section>
      <section className="card stack">
        <h2>权限矩阵</h2>
        <div className="row legend">
          <span className="pm all">✓ 允许</span><span className="pm scope">范围：只限负责的作品 / 限额</span><span className="pm partial">只读 / 摘要 / 申请 / 自己的</span><span className="pm addon">附加：需站主单独授予</span><span className="pm none">— 不允许</span>
        </div>
        <div className="table-wrap">
          <table className="perm-matrix">
            <thead>
              <tr><th>权限</th>{ROLE_KEYS.map((k) => <th key={k} className={focus === k ? "focus" : ""}>{ROLE_LABELS[k]}</th>)}</tr>
            </thead>
            <tbody>
              {PERMISSION_GROUPS.map((g) => (
                <GroupRows key={g.label} label={g.label} keys={g.keys.filter((k) => k in PERMISSIONS) as PermissionKey[]} focus={focus} cls={cls} />
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted">普通会员不在表中：会员只能观看、评论、发帖和投稿自己的作品，并受站点开关和频率限制约束。站主的权限同样受“最后一位站主保护”和“不能自审”限制。</p>
      </section>
    </div>
  );
}

function GroupRows({ label, keys, focus, cls }: { label: string; keys: PermissionKey[]; focus: RoleKey | null; cls: (m: GrantMode | undefined) => string }) {
  return (
    <>
      <tr className="group"><td colSpan={ROLE_KEYS.length + 1}>{label}</td></tr>
      {keys.map((p) => (
        <tr key={p}>
          <td>{PERMISSIONS[p].label}<br /><small className="muted mono">{p}</small></td>
          {ROLE_KEYS.map((k) => {
            const m = roleMode(k, p);
            return <td key={k} className={`pm ${cls(m)} ${focus === k ? "focus" : ""}`}>{m ? MODE_LABELS[m] : "—"}</td>;
          })}
        </tr>
      ))}
    </>
  );
}

export function AdminStaff() {
  const { me } = useSession();
  const reauth = useReauth();
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>((params.get("tab") as Tab) || (params.get("promote") ? "promote" : "members"));
  const [members, setMembers] = useState<Member[] | null>(null);
  const [showRemoved, setShowRemoved] = useState(false);
  const [filterRole, setFilterRole] = useState<string>("");
  const [filterText, setFilterText] = useState(params.get("promote") ? "" : params.get("q") ?? "");
  const [invites, setInvites] = useState<Invitation[]>([]);
  const [series, setSeries] = useState<Series[]>([]);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [newLink, setNewLink] = useState<{ url: string; label: string } | null>(null);
  const [inviteRole, setInviteRole] = useState<RoleSpec[]>([]);
  const [inviteNote, setInviteNote] = useState("");
  const [editing, setEditing] = useState<Member | null>(null);
  const [editRoles, setEditRoles] = useState<RoleSpec[]>([]);
  const [reason, setReason] = useState("");
  const [granting, setGranting] = useState<Member | null>(null);
  const [grantKey, setGrantKey] = useState("");
  const [grantDays, setGrantDays] = useState("");
  const dlg = useRef<HTMLDialogElement>(null);
  const grantDlg = useRef<HTMLDialogElement>(null);

  // 提升会员
  const [q, setQ] = useState(params.get("q") ?? "");
  const [cands, setCands] = useState<Candidate[] | null>(null);
  const [picked, setPicked] = useState<Candidate | null>(null);
  const [promoteRole, setPromoteRole] = useState<RoleSpec[]>([]);
  const [promoteReason, setPromoteReason] = useState("");

  const isOwner = !!me?.staff?.roles.some((r) => r.role_key === "owner");
  const grantable: RoleKey[] = isOwner ? [...ROLE_KEYS] : ROLE_KEYS.filter((k) => !GLOBAL_ONLY.includes(k));
  const canInvite = can(me, "staff.invite");
  const canManage = me?.staff?.permissions["staff.roles.manage"]?.mode === "all" || me?.staff?.permissions["staff.roles.manage"]?.mode === "limited";

  const load = useCallback(async () => {
    try {
      const [m, s] = await Promise.all([api<Member[]>("GET", `/admin/staff${showRemoved ? "?include_removed=1" : ""}`), api<Series[]>("GET", "/admin/series")]);
      setMembers(m.data);
      setSeries(s.data);
      if (canInvite) setInvites((await api<Invitation[]>("GET", "/admin/staff/invitations")).data);
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }, [canInvite, showRemoved]);
  useEffect(() => { void load(); }, [load]);

  const search = useCallback(async (text: string) => {
    if (!text.trim()) return setCands(null);
    try { setCands((await api<Candidate[]>("GET", `/admin/staff/candidates?q=${encodeURIComponent(text.trim())}`)).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  // 从会员管理页跳转过来：自动搜索并选中
  useEffect(() => {
    const uid = params.get("promote");
    const qq = params.get("q");
    if (!uid || !qq || !canInvite) return;
    void (async () => {
      try {
        const r = await api<Candidate[]>("GET", `/admin/staff/candidates?q=${encodeURIComponent(qq)}`);
        setCands(r.data);
        const hit = r.data.find((x) => x.user_id === uid);
        if (hit?.promotable) setPicked(hit);
      } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
    })();
  }, [params, canInvite]);

  const seriesName = (id: string) => series.find((s) => s.id === id)?.title ?? id;
  const describe = (r: RoleSpec) => `${ROLE_LABELS[r.role_key]}${r.scope_mode === "series" ? `（${r.series_ids.map(seriesName).join("、")}）` : ""}`;

  const shown = useMemo(() => {
    const t = filterText.trim().toLowerCase();
    return (members ?? []).filter((m) => (!filterRole || m.roles.some((r) => r.role_key === filterRole)) && (!t || m.login_name.toLowerCase().includes(t) || (m.display_name ?? "").toLowerCase().includes(t)));
  }, [members, filterRole, filterText]);
  const counts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const m of members ?? []) if (m.status === "active") for (const r of m.roles) out[r.role_key] = (out[r.role_key] ?? 0) + 1;
    return out;
  }, [members]);

  const switchTab = (t: Tab) => { setTab(t); setMsg(null); const p = new URLSearchParams(); if (t !== "members") p.set("tab", t); setParams(p, { replace: true }); };

  async function createInvite() {
    setMsg(null);
    const role = inviteRole[0];
    if (!role) return setMsg({ kind: "error", text: "请选择一个角色" });
    try {
      const r = await reauth(() => api<{ invite_url: string; expires_at: string }>("POST", "/admin/staff/invitations", { note: inviteNote, role }, { idempotent: true }));
      setNewLink({ url: r.data.invite_url, label: `${describe(role)} · ${fmt(r.data.expires_at)} 前有效` });
      setInviteRole([]);
      setInviteNote("");
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  async function createViewerInvite() {
    try {
      const r = await api<{ invite_url: string; expires_at: string }>("POST", "/admin/account-invitations", { note: inviteNote }, { idempotent: true });
      setNewLink({ url: r.data.invite_url, label: `观众账号 · ${fmt(r.data.expires_at)} 前有效` });
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  async function promote() {
    if (!picked) return;
    const role = promoteRole[0];
    if (!role) return setMsg({ kind: "error", text: "请选择一个角色" });
    if (role.scope_mode === "series" && role.series_ids.length === 0) return setMsg({ kind: "error", text: "“只负责指定作品”需要至少勾选一部作品" });
    if (promoteReason.trim().length < 2) return setMsg({ kind: "error", text: "请填写提升原因（写入审计）" });
    if (!confirm(`确定把 ${picked.display_name ?? picked.login_name}（@${picked.login_name}）提升为「${describe(role)}」？\n对方会被登出，重新登录后即可进入后台。`)) return;
    try {
      await reauth(() => api("POST", "/admin/staff/promotions", { user_id: picked.user_id, role, reason: promoteReason.trim() }));
      setMsg({ kind: "ok", text: `已把 @${picked.login_name} 提升为${describe(role)}。对方已收到站内通知，重新登录后即可进入后台。` });
      setPicked(null); setPromoteRole([]); setPromoteReason(""); setCands(null); setQ("");
      await load();
      switchTab("members");
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  async function saveRoles() {
    if (!editing) return;
    if (editRoles.length === 0) {
      // 取消全部角色 = 移除工作人员身份（账号保留为普通会员）
      if (!confirm(`没有保留任何角色，将移除 ${editing.display_name}（@${editing.login_name}）的工作人员身份：全部角色和附加权限会被撤销，账号保留为普通会员，之后可以再次提升。确定吗？`)) return;
      try {
        await reauth(() => api("POST", `/admin/staff/${editing.membership_id}/removal`, { expected_version: editing.version, reason }));
        dlg.current?.close();
        setMsg({ kind: "ok", text: `已移除 ${editing.display_name} 的工作人员身份，账号已转为普通会员。` });
        await load();
      } catch (e) { dlg.current?.close(); setMsg({ kind: "error", text: errorText(e) }); }
      return;
    }
    try {
      await reauth(() => api("PATCH", `/admin/staff/${editing.membership_id}/roles`, { roles: editRoles, expected_version: editing.version, reason }));
      dlg.current?.close();
      setMsg({ kind: "ok", text: `已更新 ${editing.display_name} 的角色；对方需要重新登录。` });
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); dlg.current?.close(); }
  }

  async function setSuspended(m: Member, suspended: boolean) {
    const why = prompt(suspended ? `停用 ${m.display_name} 的原因（停用后无法进入后台，可随时恢复）：` : `恢复 ${m.display_name} 的原因：`);
    if (!why) return;
    try {
      await reauth(() => api("POST", `/admin/staff/${m.membership_id}/suspension`, { suspended, expected_version: m.version, reason: why }));
      setMsg({ kind: "ok", text: suspended ? `已停用 ${m.display_name}` : `已恢复 ${m.display_name}` });
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  async function removeStaff(m: Member) {
    const why = prompt(`移除 ${m.display_name}（@${m.login_name}）的工作人员身份？\n全部角色和附加权限会被撤销，账号保留为普通会员，之后可以再次提升。\n\n请填写原因：`);
    if (!why) return;
    try {
      await reauth(() => api("POST", `/admin/staff/${m.membership_id}/removal`, { expected_version: m.version, reason: why }));
      setMsg({ kind: "ok", text: `已移除 ${m.display_name} 的工作人员身份，账号已转为普通会员。` });
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  const eligibleGrants = (m: Member) =>
    (Object.keys(PERMISSIONS) as PermissionKey[]).filter((k) => isGrantablePermission(k) && m.roles.some((r) => ["addon", "special"].includes(roleMode(r.role_key, k) ?? "")) && !m.grants.some((g) => g.permission_key === k));

  async function addGrant() {
    if (!granting || !grantKey) return;
    const why = prompt(`授予「${permLabel(grantKey)}」的原因：`);
    if (!why) return;
    try {
      await reauth(() => api("POST", `/admin/staff/${granting.membership_id}/grants`, { permission_key: grantKey, reason: why, valid_days: grantDays ? Number(grantDays) : null }));
      setMsg({ kind: "ok", text: `已授予「${permLabel(grantKey)}」` });
      setGrantKey(""); setGrantDays("");
      grantDlg.current?.close();
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); grantDlg.current?.close(); }
  }
  async function revokeGrant(m: Member, g: Grant) {
    const why = prompt(`收回「${permLabel(g.permission_key)}」的原因：`);
    if (!why) return;
    try {
      await reauth(() => api("POST", `/admin/staff/${m.membership_id}/grants/${g.grant_id}/revoke`, { reason: why }));
      setMsg({ kind: "ok", text: `已收回「${permLabel(g.permission_key)}」` });
      grantDlg.current?.close();
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }

  return (
    <div className="stack">
      <h1>工作人员</h1>
      <div className="stat-grid staff-stats">
        <div className="card stat"><span className="muted">在职</span><b>{members?.filter((m) => m.status === "active").length ?? "—"}</b></div>
        <div className="card stat"><span className="muted">已停用</span><b>{members?.filter((m) => m.status === "suspended").length ?? "—"}</b></div>
        <div className="card stat"><span className="muted">待接受邀请</span><b>{invites.filter((i) => i.status === "open").length}</b></div>
        <div className="card stat"><span className="muted">未开二次验证（站主 / 超管）</span><b>{members?.filter((m) => m.status === "active" && !m.mfa_confirmed && m.roles.some((r) => GLOBAL_ONLY.includes(r.role_key))).length ?? "—"}</b></div>
      </div>
      <div className="row admin-tabs" role="tablist">
        <button role="tab" aria-selected={tab === "members"} className={`btn small ${tab === "members" ? "primary" : ""}`} onClick={() => switchTab("members")}>成员管理</button>
        {canInvite && <button role="tab" aria-selected={tab === "promote"} className={`btn small ${tab === "promote" ? "primary" : ""}`} onClick={() => switchTab("promote")}>从会员提升</button>}
        <button role="tab" aria-selected={tab === "matrix"} className={`btn small ${tab === "matrix" ? "primary" : ""}`} onClick={() => switchTab("matrix")}>权限责任表</button>
        {canInvite && <button role="tab" aria-selected={tab === "invites"} className={`btn small ${tab === "invites" ? "primary" : ""}`} onClick={() => switchTab("invites")}>邀请链接</button>}
      </div>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}

      {tab === "members" && (
        <section className="card stack">
          <div className="row member-filters">
            <input aria-label="搜索成员" placeholder="搜索登录名或昵称" value={filterText} onChange={(e) => setFilterText(e.target.value)} />
            <select aria-label="按角色筛选" value={filterRole} onChange={(e) => setFilterRole(e.target.value)}>
              <option value="">全部角色</option>
              {ROLE_KEYS.map((k) => <option key={k} value={k}>{ROLE_LABELS[k]}（{counts[k] ?? 0}）</option>)}
            </select>
            <label className="check-label"><input type="checkbox" checked={showRemoved} onChange={(e) => setShowRemoved(e.target.checked)} />显示已移除的成员</label>
          </div>
          {!members ? <p className="muted">正在加载…</p> : shown.length === 0 ? <div className="empty">没有符合条件的成员</div> : (
            <div className="table-wrap">
              <table className="admin-table staff-table">
                <colgroup><col style={{ width: "26%" }} /><col /><col style={{ width: "16%" }} /><col style={{ width: 150 }} /><col style={{ width: 240 }} /></colgroup>
                <thead><tr><th>成员</th><th>角色与负责范围</th><th>附加权限</th><th>最近登录</th><th>操作</th></tr></thead>
                <tbody>
                  {shown.map((m) => (
                    <tr key={m.membership_id} className={m.status !== "active" ? "dim" : ""}>
                      <td className="cell-main">
                        <b title={m.display_name}>{m.display_name}{m.is_self && <small className="muted">（我）</small>}</b>
                        <span className="sub">@{m.login_name} · 加入 {fmt(m.joined_at).split(" ")[0]}</span>
                        <span className="tags">
                          {m.status !== "active" && <span className="tag warn" title={m.removed_at ? fmt(m.removed_at) : ""}>{STATUS_LABEL[m.status] ?? m.status}</span>}
                          <span className={`tag ${m.mfa_confirmed ? "" : m.roles.some((r) => GLOBAL_ONLY.includes(r.role_key)) ? "warn" : ""}`}>{m.mfa_confirmed ? "二次验证 ✓" : "未开二次验证"}</span>
                          {!m.email_verified && <span className="tag">邮箱未验证</span>}
                        </span>
                        {m.approvals && <span className="sub" title={Object.entries(m.approvals.tasks).map(([key, n]) => reviewTasks[key] + " " + n).join(" · ")}>审核通过：近 30 天 {m.approvals.month} 次 · 累计 {m.approvals.total} 次</span>}
                      </td>
                      <td><span className="tags">{m.roles.length ? m.roles.map((r) => <span key={r.role_key} className="tag accent" title={ROLE_DUTIES[r.role_key].summary}>{describe(r)}</span>) : <span className="muted">无角色</span>}</span></td>
                      <td><span className="tags">{m.grants.length ? m.grants.map((g) => <span key={g.grant_id} className="tag" title={`${g.reason}（${g.granted_by_login ?? ""} 授予）`}>{permLabel(g.permission_key)}{g.valid_until ? ` · 至 ${fmt(g.valid_until).split(" ")[0]}` : ""}</span>) : <span className="muted">—</span>}</span></td>
                      <td className="nowrap">{fmt(m.last_login_at)}{m.last_login_ip && <span className="sub mono">{m.last_login_ip}</span>}</td>
                      <td>
                        <div className="row-actions">
                          {can(me, "user.read") && <Link className="btn small ghost" to={`/admin/members?open=${encodeURIComponent(m.user_id)}`} title="查看资料，调整积分、退出所有设备、停用账号">资料</Link>}
                        {canManage && !m.is_self && m.status !== "removed" && (
                          <>
                            {m.status === "active" && <button className="btn small" onClick={() => { setEditing(m); setEditRoles(m.roles); setReason(""); dlg.current?.showModal(); }}>修改角色</button>}
                            {isOwner && m.status === "active" && <button className="btn small ghost" onClick={() => { setGranting(m); setGrantKey(""); setGrantDays(""); grantDlg.current?.showModal(); }}>附加权限</button>}
                            <button className="btn small ghost" onClick={() => setSuspended(m, m.status === "active")}>{m.status === "active" ? "停用" : "恢复"}</button>
                            <button className="btn small ghost danger" onClick={() => removeStaff(m)}>移除</button>
                          </>
                        )}
                        {m.status === "removed" && canInvite && <button className="btn small ghost" onClick={() => { setQ(m.login_name); void search(m.login_name); switchTab("promote"); }}>重新提升</button>}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="muted">点“资料”可查看账号详情，并调整积分、退出所有设备或停用整个账号。“停用”是暂时冻结后台权限，可随时恢复；“移除”会撤销全部角色，账号转为普通会员。修改角色、停用、移除后，对方的登录会立即失效。不能操作自己的账号。</p>
        </section>
      )}

      {tab === "promote" && canInvite && (
        <section className="card stack">
          <h2>把已注册的会员提升为工作人员</h2>
          <p className="muted">适合员工已经自己注册了会员账号的情况，不用再发邀请链接。提升后对方会被登出，重新登录即可进入后台；站主、超管角色还需要绑定验证器（二次验证）。</p>
          <form className="row" onSubmit={(e) => { e.preventDefault(); setPicked(null); void search(q); }}>
            <input aria-label="搜索会员" placeholder="输入登录名、昵称或完整邮箱" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1, minWidth: 220 }} />
            <button className="btn">搜索</button>
          </form>
          {cands && (cands.length === 0 ? <p className="muted">没有找到符合的会员</p> : (
            <div className="table-wrap">
              <table className="admin-table">
                <colgroup><col /><col style={{ width: 160 }} /><col style={{ width: 160 }} /><col style={{ width: 90 }} /><col style={{ width: 120 }} /></colgroup>
                <thead><tr><th>会员</th><th>注册时间</th><th>最近登录</th><th>邮箱</th><th /></tr></thead>
                <tbody>
                  {cands.map((u) => (
                    <tr key={u.user_id} className={picked?.user_id === u.user_id ? "picked" : ""}>
                      <td className="cell-main"><b>{u.display_name ?? "—"}</b><span className="sub">@{u.login_name}</span></td>
                      <td className="nowrap">{fmt(u.registered_at)}</td>
                      <td className="nowrap">{fmt(u.last_login_at)}</td>
                      <td>{u.email_verified ? "已验证" : <span className="muted">未验证</span>}</td>
                      <td>{u.promotable ? <button className={`btn small ${picked?.user_id === u.user_id ? "primary" : ""}`} onClick={() => setPicked(u)}>{picked?.user_id === u.user_id ? "已选择" : "选择"}</button> : <small className="muted">{u.blocked_reason}</small>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          {picked && (
            <div className="stack card">
              <h3 style={{ margin: 0 }}>提升 {picked.display_name ?? picked.login_name}（@{picked.login_name}）</h3>
              <p className="muted">请确认这是你的员工本人：可以请对方告诉你登录名，或对照最近登录时间。选择一个角色（之后可以在“成员管理”里再加角色）：</p>
              <RoleEditor value={promoteRole} onChange={setPromoteRole} series={series} allowed={grantable} single />
              <div className="field"><label htmlFor="pr-reason">提升原因（写入审计）</label><input id="pr-reason" maxLength={200} placeholder="例如：新进内容编辑，负责短剧上架" value={promoteReason} onChange={(e) => setPromoteReason(e.target.value)} /></div>
              <div className="row">
                <button className="btn primary" onClick={promote}>确认提升</button>
                <button className="btn ghost" onClick={() => setPicked(null)}>取消</button>
              </div>
            </div>
          )}
        </section>
      )}

      {tab === "matrix" && <PermissionMatrix highlight={null} />}

      {tab === "invites" && canInvite && (
        <section className="card stack">
          {newLink && (
            <div className="card stack">
              <h2>邀请链接（只显示这一次）</h2>
              <p className="muted">{newLink.label}。链接只能使用一次，请通过可靠渠道单独发给对方。</p>
              <div className="mono card">{newLink.url}</div>
              <div className="row">
                <button className="btn small" onClick={() => navigator.clipboard.writeText(newLink.url).then(() => setMsg({ kind: "ok", text: "已复制邀请链接" }))}>复制</button>
                <button className="btn small ghost" onClick={() => setNewLink(null)}>关闭</button>
              </div>
            </div>
          )}
          <h2>邀请新工作人员</h2>
          <p className="muted">对方还没有账号时使用：打开链接即可注册并成为工作人员。已经是会员的员工，请用“从会员提升”。邀请 24 小时内有效、只能使用一次。</p>
          <RoleEditor value={inviteRole} onChange={setInviteRole} series={series} allowed={grantable} single />
          <div className="field"><label htmlFor="inv-note">备注（仅后台可见）</label><input id="inv-note" maxLength={100} value={inviteNote} onChange={(e) => setInviteNote(e.target.value)} /></div>
          <div className="row">
            <button className="btn primary" onClick={createInvite}>生成工作人员邀请</button>
            {can(me, "user.invite") && <button className="btn" onClick={createViewerInvite}>生成观众账号邀请</button>}
          </div>
          {invites.length > 0 && (
            <div className="table-wrap">
              <table className="admin-table">
                <colgroup><col style={{ width: "28%" }} /><col /><col style={{ width: 120 }} /><col style={{ width: 80 }} /><col style={{ width: 160 }} /><col style={{ width: 80 }} /></colgroup>
                <thead><tr><th>角色</th><th>备注</th><th>邀请人</th><th>状态</th><th>有效期至</th><th /></tr></thead>
                <tbody>
                  {invites.map((i) => (
                    <tr key={i.invitation_id}>
                      <td>{describe({ role_key: i.role_key, scope_mode: i.scope_mode as "all" | "series", series_ids: i.series_ids })}</td>
                      <td>{i.note || "—"}</td>
                      <td>{i.invited_by_login ? `@${i.invited_by_login}` : "—"}</td>
                      <td>{STATUS_LABEL[i.status] ?? i.status}</td>
                      <td>{fmt(i.expires_at)}</td>
                      <td>{i.status === "open" && <button className="btn small ghost" onClick={async () => { try { await api("DELETE", `/admin/staff/invitations/${i.invitation_id}`); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } }}>撤销</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <dialog ref={dlg} aria-labelledby="edit-title" className="wide">
        {editing && (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void saveRoles(); }}>
            <h2 id="edit-title">修改 {editing.display_name} 的角色</h2>
            <p className="muted">可以同时担任多个角色。每个角色负责什么，见“权限责任表”。</p>
            <RoleEditor value={editRoles} onChange={setEditRoles} series={series} allowed={grantable} />
            <div className="field"><label htmlFor="reason">变更原因（写入审计）</label><input id="reason" value={reason} minLength={2} maxLength={200} onChange={(e) => setReason(e.target.value)} required /></div>
            <div className="alert warn">保存后该成员的全部登录会话会立即失效。</div>
            <div className="row">
              <button className="btn primary">保存</button>
              <button type="button" className="btn ghost" onClick={() => dlg.current?.close()}>取消</button>
            </div>
          </form>
        )}
      </dialog>

      <dialog ref={grantDlg} aria-labelledby="grant-title">
        {granting && (
          <div className="stack">
            <h2 id="grant-title">{granting.display_name} 的附加权限</h2>
            <p className="muted">附加权限是在角色之外，单独开给某个人的额外能力（权限责任表中标为“附加”的格子），只有站主可以授予。</p>
            {granting.grants.length > 0 && (
              <ul className="list">
                {granting.grants.map((g) => (
                  <li key={g.grant_id}><span>{permLabel(g.permission_key)} <small className="muted">{g.reason}{g.valid_until ? ` · 至 ${fmt(g.valid_until)}` : " · 长期"}</small></span><button className="btn small ghost" onClick={() => revokeGrant(granting, g)}>收回</button></li>
                ))}
              </ul>
            )}
            {eligibleGrants(granting).length === 0 ? <p className="muted">此成员目前的角色没有可附加的权限。</p> : (
              <>
                <div className="field">
                  <label htmlFor="grant-key">新增附加权限</label>
                  <select id="grant-key" value={grantKey} onChange={(e) => setGrantKey(e.target.value)}>
                    <option value="">请选择</option>
                    {eligibleGrants(granting).map((k) => <option key={k} value={k}>{permLabel(k)}</option>)}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="grant-days">有效天数（留空 = 长期，可随时收回）</label>
                  <input id="grant-days" type="number" min={1} max={365} value={grantDays} onChange={(e) => setGrantDays(e.target.value)} />
                </div>
              </>
            )}
            <div className="row">
              {eligibleGrants(granting).length > 0 && <button className="btn primary" disabled={!grantKey} onClick={addGrant}>授予</button>}
              <button className="btn ghost" onClick={() => grantDlg.current?.close()}>关闭</button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}
