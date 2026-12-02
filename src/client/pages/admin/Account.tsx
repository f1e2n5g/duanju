import { Link } from "react-router";
import { useSession } from "../../session";
import { ChangePasswordCard } from "../me";

/** 后台「我的账号」：本人资料摘要 + 修改密码（站主 2026-11-28） */
export function AdminAccount() {
  const { me } = useSession();
  if (!me?.staff) return null;
  return (
    <div className="stack">
      <h1>我的账号</h1>
      <section className="card">
        <h2>账号资料</h2>
        <ul className="list">
          <li><span>昵称</span><b>{me.identity?.display_name}</b></li>
          <li><span>登录名</span><b>@{me.login_name}</b></li>
          <li><span>后台角色</span><b>{me.staff.roles.map((r) => r.label).join("、") || "—"}</b></li>
          <li><span>绑定邮箱</span><b>{me.email ?? "未绑定"}</b></li>
          <li><span>二次验证</span><b>{me.mfa_confirmed ? "已绑定验证器" : "未绑定"}</b></li>
        </ul>
        <p className="muted" style={{ marginTop: 8 }}>更换头像、昵称、邮箱或管理登录设备，请到<Link to="/settings/account">前台账号设置</Link>。</p>
      </section>
      {me.has_password === false
        ? <div className="alert warn">你是用第三方账号注册的，还没有密码。请先到<Link to="/settings/account#password">账号设置</Link>设置密码。</div>
        : <ChangePasswordCard />}
    </div>
  );
}
