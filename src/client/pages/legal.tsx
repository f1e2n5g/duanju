import { useEffect } from "react";
import { Link, useParams } from "react-router";
import { FanRules } from "./fan-rules";

// 协议页（规格 /legal/:document）。内容只描述本站实际收集与处理的数据；站主可随时修订。
const UPDATED = "2026-11-21";

function Privacy() {
  return (
    <>
      <h1>隐私政策</h1>
      <p className="muted">更新日期：{UPDATED}</p>
      <p>本政策说明「武凯凯武主群」（duanju.example.com，下称“本站”）收集哪些个人信息、如何使用和保护。</p>
      <h2>我们收集的信息</h2>
      <ul>
        <li><b>账号资料</b>：登录名、昵称、密码（只保存不可还原的加密摘要）、你主动绑定的邮箱。</li>
        <li><b>第三方登录</b>：你使用 Google、Discord、LINE 等账号登录或绑定时，本站只读取该平台提供的用户唯一编号和昵称；Google、Discord 提供且已验证的邮箱会在注册时作为账号邮箱。本站不保存第三方平台的访问令牌，也不会代你在第三方平台发布内容。</li>
        <li><b>抖音主页</b>：你主动填写的抖音主页链接与抖音号，会公开显示在你的个人页。</li>
        <li><b>安全记录</b>：登录时间、IP 地址、大致地区和设备类型，用于防止盗号与滥用。</li>
        <li><b>使用记录</b>：观看进度、追剧、点赞、评论、签到、积分与兑换记录。</li>
        <li><b>你上传的内容</b>：二创影片、贴吧帖子、图片和音频；审核通过后会公开展示。</li>
      </ul>
      <h2>我们如何使用</h2>
      <ul>
        <li>提供登录、观看、投稿、评论、积分等功能；</li>
        <li>保障账号与站点安全，处理违规内容和举报；</li>
        <li>发送验证码与必要的账号通知邮件。</li>
      </ul>
      <p>本站不出售个人信息，也不把个人信息用于广告推送。</p>
      <h2>存储与第三方服务</h2>
      <p>网站、数据库与影片文件运行在 Cloudflare；验证邮件通过 Cloudflare 或 Resend 发送。上述服务商仅为提供服务处理必要的数据。</p>
      <h2>你的权利</h2>
      <ul>
        <li>在「账号设置」中修改昵称、邮箱，解除第三方登录或抖音绑定，退出其他设备；</li>
        <li>可申请注销账号，注销后账号资料会被删除或匿名化（法律要求保留的记录除外）。</li>
      </ul>
      <h2>联系我们</h2>
      <p>如对本政策或个人信息处理有疑问，请登录后在贴吧联系官方账号，或通过站点公告中的联系方式与我们联系。</p>
    </>
  );
}

function Terms() {
  return (
    <>
      <h1>用户协议</h1>
      <p className="muted">更新日期：{UPDATED}</p>
      <ol>
        <li>注册或登录即表示你同意本协议与<Link to="/legal/privacy">隐私政策</Link>。</li>
        <li>请妥善保管账号；通过你的账号进行的操作视为你本人行为。</li>
        <li>站内正片的著作权归权利人所有，仅供在线观看，不得下载、录制或转载。</li>
        <li>你上传的二创与帖子须为本人创作或已获授权，不得含有违法、侵权、色情、暴力或骚扰内容；本站可审核、隐藏或删除违规内容，并视情节限制或停用账号。</li>
        <li>积分仅限本站内使用，不能兑换现金；本站可调整积分规则并提前公告。</li>
        <li>本站可能因维护或不可抗力暂停服务；协议更新后会在站内公布，继续使用即视为同意更新后的协议。</li>
      </ol>
    </>
  );
}

export function LegalPage() {
  const { document: doc } = useParams();
  const title = doc === "privacy" ? "隐私政策" : doc === "terms" ? "用户协议" : doc === "fanwork" ? "二创投稿规范" : null;
  useEffect(() => { if (title) window.document.title = `${title} · 武凯凯武主群`; }, [title]);
  if (!title) return <div className="empty"><p>找不到这个页面。</p><Link to="/">回首页</Link></div>;
  return (
    <article className="card stack legal">
      {doc === "privacy" ? <Privacy /> : doc === "fanwork" ? <FanRules /> : <Terms />}
      <p className="muted"><Link to="/legal/privacy">隐私政策</Link> · <Link to="/legal/terms">用户协议</Link> · <Link to="/legal/fanwork">二创投稿规范</Link></p>
    </article>
  );
}

export function LegalLinks() {
  return <p className="muted" style={{ textAlign: "center", fontSize: 12 }}>登录或注册即表示同意<Link to="/legal/terms">用户协议</Link>与<Link to="/legal/privacy">隐私政策</Link></p>;
}
