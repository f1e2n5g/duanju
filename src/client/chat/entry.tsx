import { lazy, Suspense, useState } from "react";
import { useNavigate } from "react-router";
import { api, errorText } from "../api";
import { useSession } from "../session";

/** 轻量入口：会员主页「私信」按钮、内容页「分享给好友」按钮；聊天页面本身按需加载 */
const ShareToChatSheet = lazy(() => import("./ChatPages").then((m) => ({ default: m.ShareToChatSheet })));

export function DmButton({ profileId, className = "btn small" }: { profileId: string; className?: string }) {
  const { me } = useSession();
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  if (me?.identity?.id === profileId) return null;
  return (
    <button type="button" className={className} disabled={busy} onClick={async () => {
      if (!me) return nav("/login", { state: { from: location.pathname } });
      setBusy(true);
      try { nav(`/messages/${(await api<{ id: string }>("POST", "/chat/dm", { to: profileId })).data.id}`); }
      catch (e) { alert(errorText(e)); }
      finally { setBusy(false); }
    }}>私信</button>
  );
}

export function ShareToChatButton({ share, className = "btn small", label = "分享给好友" }: { share: { type: "content" | "post" | "novel" | "series" | "podcast" | "reward"; id: string; title: string }; className?: string; label?: string }) {
  const { me } = useSession();
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={className} onClick={(e) => { e.stopPropagation(); if (!me) nav("/login", { state: { from: location.pathname } }); else setOpen(true); }}>{label}</button>
      {open && <Suspense fallback={null}><ShareToChatSheet share={share} onClose={() => setOpen(false)} /></Suspense>}
    </>
  );
}
