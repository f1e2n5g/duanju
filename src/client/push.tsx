import { useEffect, useState } from "react";
import { api, errorText } from "./api";

const b64ToBytes = (s: string) => {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
};
const supported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = () => window.matchMedia?.("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

/** 「我的」页里的浏览器推送开关 */
export function PushToggle() {
  const [cfg, setCfg] = useState<{ enabled: boolean; public_key: string | null } | null>(null);
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    api<{ enabled: boolean; public_key: string | null }>("GET", "/push/config").then((r) => setCfg(r.data)).catch(() => setCfg({ enabled: false, public_key: null }));
    if (supported()) navigator.serviceWorker.getRegistration("/").then(async (reg) => setOn(!!(await reg?.pushManager.getSubscription()) && Notification.permission === "granted")).catch(() => undefined);
  }, []);

  if (!cfg?.enabled) return null;
  if (!supported()) {
    return <p className="muted push-row">{isIos() && !standalone() ? "iPhone 需要先用 Safari「分享 → 添加到主屏幕」，从主屏幕打开本站后才能开启推送。" : "这个浏览器不支持推送通知（微信、QQ 内置浏览器不支持，请用系统浏览器打开）。"}</p>;
  }

  const enable = async () => {
    setBusy(true); setMsg("");
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { setMsg("你没有允许通知。可以在浏览器的网站设置里改成「允许」。"); return; }
      const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(cfg.public_key!) }));
      await api("POST", "/push/subscribe", sub.toJSON());
      await api("POST", "/push/test");
      setOn(true); setMsg("已开启。刚刚发了一条测试通知。");
    } catch (e) { setMsg(errorText(e) || "开启失败，请稍后再试"); } finally { setBusy(false); }
  };
  const disable = async () => {
    setBusy(true); setMsg("");
    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager.getSubscription();
      if (sub) { await api("POST", "/push/unsubscribe", { endpoint: sub.endpoint }).catch(() => undefined); await sub.unsubscribe(); }
      setOn(false); setMsg("已关闭推送。");
    } finally { setBusy(false); }
  };

  return (
    <div className="push-row">
      <span><b>浏览器推送</b><small className="muted menu-sub">新私信、群聊 @ 我和站内通知，不开网站也能收到</small></span>
      <button type="button" className={`btn small ${on ? "ghost" : "primary"}`} disabled={busy} onClick={on ? disable : enable}>{on ? "关闭" : "开启"}</button>
      {msg && <small className="muted push-msg">{msg}</small>}
    </div>
  );
}
