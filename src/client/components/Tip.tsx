import { useState } from "react";
import { useSession, type TipInfo } from "../session";
import { BottomSheet } from "./Sheet";
import { Sticker } from "./Art";

/**
 * 打赏支持（站主 2026-11-27）：公众号二维码 → 关注后在公众号文章底部「赞赏」。
 * 同一部手机扫不了自己屏幕上的码，所以按打开环境给不同提示：
 * 微信里 = 长按识别；其他浏览器 = 保存二维码后到微信「扫一扫 › 相册」，或复制公众号名称去微信搜索。
 */
const inWeChat = () => typeof navigator !== "undefined" && /MicroMessenger/i.test(navigator.userAgent);

export function useTip(): TipInfo | null {
  const { site } = useSession();
  return site?.tip?.enabled ? site.tip : null;
}

export function TipSheet({ tip, onClose }: { tip: TipInfo; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const wx = inWeChat();
  const copyName = async () => {
    try { await navigator.clipboard.writeText(tip.account_name); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* 不支持剪贴板 */ }
  };
  const head = <div className="sheet-head"><b>💗 支持作者</b><button className="btn small ghost" onClick={onClose} aria-label="关闭">✕</button></div>;
  return (
    <BottomSheet label="打赏支持" className="tip-sheet" onClose={onClose} head={head}>
      <div className="tip-body">
        <div className="tip-qr-frame">
          <img src={tip.qr_url} alt={tip.account_name ? `公众号「${tip.account_name}」二维码` : "公众号二维码"} width={220} height={220} decoding="async" />
        </div>
        {tip.account_name && <b className="tip-name">{tip.account_name}</b>}
        {tip.message && <p className="tip-msg">{tip.message}</p>}
        <ol className="tip-steps">
          {wx ? (
            <li><b>长按上方二维码</b> → 识别图中二维码 → 关注公众号</li>
          ) : (
            <li>电脑上：用微信<b>扫一扫</b>上方二维码<br />手机上：先点<b>保存二维码</b>，再到微信「扫一扫」右上角选<b>相册</b></li>
          )}
          <li>打开公众号文章，拉到底部点<b>「赞赏」</b>即可支持作者</li>
        </ol>
        <div className="tip-actions">
          {!wx && <a className="btn primary" href={tip.qr_url} download="wkkw-公众号二维码.jpg">保存二维码</a>}
          {tip.account_name && <button className="btn" onClick={() => void copyName()}>{copied ? "已复制，去微信搜索" : "复制公众号名称"}</button>}
          {tip.article_url && <a className="btn" href={tip.article_url} target="_blank" rel="noopener noreferrer">打开打赏文章</a>}
        </div>
        {tip.article_url && !wx && <small className="muted">「赞赏」只能在微信里完成；在其他浏览器打开文章只能看，不能付款。</small>}
      </div>
    </BottomSheet>
  );
}

/** 播放页右侧按钮列的「打赏」按钮 */
export function TipRailButton() {
  const tip = useTip();
  const [open, setOpen] = useState(false);
  if (!tip?.show_watch) return null;
  return (
    <>
      <button className="rail-btn tip-rail" onClick={() => setOpen(true)} aria-label="打赏支持">
        <Sticker name="act-tip" />
        <span>打赏</span>
      </button>
      {open && <TipSheet tip={tip} onClose={() => setOpen(false)} />}
    </>
  );
}

const BANNER_KEY = "wkkw-tip-banner-hidden-until";
/** 首页顶部横幅：可关闭，关闭后 7 天内不再出现 */
export function TipBanner() {
  const tip = useTip();
  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState(() => { try { return Number(localStorage.getItem(BANNER_KEY) ?? "0") > Date.now(); } catch { return false; } });
  if (!tip?.show_home) return null;
  const close = () => {
    try { localStorage.setItem(BANNER_KEY, String(Date.now() + 7 * 86_400_000)); } catch { /* 隐私模式 */ }
    setHidden(true);
  };
  return (
    <>
      {!hidden && (
        <div className="tip-banner" role="region" aria-label="打赏支持">
          <button className="tip-banner-main" onClick={() => setOpen(true)}>💗 喜欢武凯凯武？到公众号支持作者 <b>打赏 ›</b></button>
          <button className="tip-banner-close" onClick={close} aria-label="关闭横幅，7 天内不再显示">×</button>
        </div>
      )}
      {open && <TipSheet tip={tip} onClose={() => setOpen(false)} />}
    </>
  );
}

/** 「我的」菜单里的入口 */
export function TipMenuItem() {
  const tip = useTip();
  const [open, setOpen] = useState(false);
  if (!tip?.show_me) return null;
  return (
    <>
      <button type="button" className="menu-btn" onClick={() => setOpen(true)}><span>支持我们 · 打赏<small className="muted menu-sub">关注公众号，在文章底部「赞赏」支持作者</small></span><span className="muted">›</span></button>
      {open && <TipSheet tip={tip} onClose={() => setOpen(false)} />}
    </>
  );
}
