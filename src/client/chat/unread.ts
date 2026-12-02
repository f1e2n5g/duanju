import { useEffect, useState } from "react";
import { api } from "../api";
import { useSession } from "../session";

/** 私信 / 群聊未读总数：登录后每 30 秒查一次，页面切回前台立刻刷新；聊天页读完会广播 chat:read */
let cache = 0;
const subs = new Set<(n: number) => void>();
let timer: number | null = null;
let inflight = false;

async function poll() {
  if (inflight || document.visibilityState === "hidden") return;
  inflight = true;
  try {
    const r = await api<{ unread: number }>("GET", "/chat/unread");
    cache = r.data.unread;
    subs.forEach((f) => f(cache));
  } catch { /* 未登录或网络问题：保留旧值 */ } finally { inflight = false; }
}

export function chatUnreadChanged(n?: number) {
  if (typeof n === "number") { cache = n; subs.forEach((f) => f(cache)); }
  else void poll();
}

export function useChatUnread(): number {
  const { me } = useSession();
  const [n, setN] = useState(cache);
  useEffect(() => {
    if (!me) { setN(0); return; }
    subs.add(setN);
    if (subs.size === 1) {
      void poll();
      timer = window.setInterval(() => void poll(), 30_000);
      document.addEventListener("visibilitychange", poll);
    }
    return () => {
      subs.delete(setN);
      if (subs.size === 0 && timer) { window.clearInterval(timer); timer = null; document.removeEventListener("visibilitychange", poll); }
    };
  }, [me?.user_id]); // eslint-disable-line react-hooks/exhaustive-deps
  return me ? n : 0;
}
