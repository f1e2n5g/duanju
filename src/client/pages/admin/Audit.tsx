import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../../api";

interface AuditEvent {
  id: string;
  actor_login: string | null;
  actor_roles: string[];
  action: string;
  target_type: string;
  target_id: string | null;
  before: unknown;
  after: unknown;
  reason: string | null;
  result: string;
  single_operator: boolean;
  request_id: string;
  created_at: string;
}

const RESULT: Record<string, string> = { success: "成功", denied: "被拒绝", failed: "失败" };

export function AdminAudit() {
  const [items, setItems] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [action, setAction] = useState("");
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async (reset: boolean) => {
    try {
      const q = new URLSearchParams();
      if (!reset && cursor) q.set("cursor", cursor);
      if (action) q.set("action", action);
      const r = await api<AuditEvent[]>("GET", `/admin/audit-events?${q}`);
      setItems((prev) => (reset ? r.data : [...prev, ...r.data]));
      setCursor(r.meta.next_cursor ?? null);
      setDone(!r.meta.next_cursor);
      setErr(null);
    } catch (e) { setErr(errorText(e)); }
  }, [cursor, action]);

  useEffect(() => { void load(true); }, [action]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="stack">
      <h1>操作审计</h1>
      <p className="muted">审计记录只追加、不可修改；不记录密码、令牌或密钥。</p>
      <div className="row">
        <label htmlFor="act">动作筛选</label>
        <select id="act" value={action} onChange={(e) => setAction(e.target.value)} style={{ maxWidth: 280 }}>
          <option value="">全部</option>
          <option value="staff.roles_change">修改角色</option>
          <option value="staff.invite">邀请工作人员</option>
          <option value="staff.invitation_accepted">接受邀请</option>
          <option value="staff.suspended">停用工作人员</option>
          <option value="staff.owner_bootstrap">站主初始化</option>
          <option value="auth.mfa_enrolled">绑定二次验证</option>
          <option value="auth.mfa_recovery_code_used">使用恢复码</option>
          <option value="user.registered">用户注册</option>
          <option value="user.email_bound">绑定邮箱</option>
          <option value="user.email_changed">更换邮箱</option>
          <option value="auth.password_reset">邮箱找回密码</option>
          <option value="series.create">新建作品</option>
        </select>
      </div>
      {err && <div className="alert error" role="alert">{err}</div>}
      {items.length === 0 && !err ? <div className="empty">暂无数据</div> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>时间（北京）</th><th>操作人</th><th>动作</th><th>对象</th><th>原因</th><th>结果</th></tr></thead>
            <tbody>
              {items.map((e) => (
                <tr key={e.id}>
                  <td>{new Date(e.created_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</td>
                  <td>{e.actor_login ?? <span className="muted">系统/初始化</span>}<br /><small>{e.actor_roles.join(",")}</small></td>
                  <td className="mono">{e.action}{e.single_operator && <span className="tag warn">单人运营</span>}</td>
                  <td><small>{e.target_type}</small><br /><small className="mono">{e.target_id}</small></td>
                  <td>{e.reason ?? "—"}</td>
                  <td>{RESULT[e.result] ?? e.result}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!done && items.length > 0 && <button className="btn" onClick={() => load(false)}>加载更多</button>}
    </div>
  );
}
