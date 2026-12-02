import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { api } from "../api";
import { useSession } from "../session";
import { Avatar } from "./Avatar";

/**
 * @提及（站主 2026-11-23）：
 * - 输入框打「@」+ 昵称时弹出候选会员，选中后插入「@昵称 」；评论或帖子公开时对方会收到站内消息。
 * - 正文里的「@昵称」用强调色显示。
 * - 未读消息数：底部导航「我的」与「消息通知」显示红点。
 */

const TOKEN = /(@[^\s@#，。！？、,.!?:：；;（）()【】[\]"'“”‘’<>]{1,30})/u;

/** 把正文中的 @昵称 标成强调色（纯文本渲染，不解析 HTML） */
export function MentionText({ text }: { text: string }): ReactNode {
  const parts = text.split(TOKEN);
  return parts.map((p, i) => (i % 2 === 1 ? <span key={i} className="mention">{p}</span> : <Fragment key={i}>{p}</Fragment>));
}

interface Cand { identity_id: string; display_name: string; avatar_url: string | null }
type Field = HTMLInputElement | HTMLTextAreaElement;

export function useMentionPicker(value: string, setValue: (v: string) => void, ref: RefObject<Field | null>) {
  const [q, setQ] = useState<string | null>(null);
  const [list, setList] = useState<Cand[]>([]);
  const [idx, setIdx] = useState(0);

  /** 根据光标前的文字判断是否正在输入 @昵称 */
  const detect = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const pos = el.selectionStart ?? el.value.length;
    const m = /@([^\s@]{0,30})$/u.exec(el.value.slice(0, pos));
    setQ(m ? m[1]! : null);
  }, [ref]);

  useEffect(() => {
    if (!q) { setList([]); return; }
    let live = true;
    const t = setTimeout(() => {
      api<Cand[]>("GET", `/mentions/suggest?q=${encodeURIComponent(q)}`)
        .then((r) => { if (live) { setList(r.data); setIdx(0); } })
        .catch(() => live && setList([]));
    }, 200);
    return () => { live = false; clearTimeout(t); };
  }, [q]);

  const pick = (c: Cand) => {
    const el = ref.current;
    const pos = el?.selectionStart ?? value.length;
    const start = value.slice(0, pos).lastIndexOf("@");
    if (start < 0) return;
    const next = `${value.slice(0, start)}@${c.display_name} ${value.slice(pos)}`;
    setValue(next);
    setQ(null);
    setList([]);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const p = start + c.display_name.length + 2;
      el.setSelectionRange(p, p);
    });
  };

  const open = q !== null && list.length > 0;
  /** 返回 true 表示按键已被候选菜单处理（调用方不要再当成发送） */
  const onKeyDown = (e: React.KeyboardEvent): boolean => {
    if (!open) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setIdx((i) => (i + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length);
      return true;
    }
    if ((e.key === "Enter" || e.key === "Tab") && !e.nativeEvent.isComposing) {
      e.preventDefault();
      pick(list[idx]!);
      return true;
    }
    if (e.key === "Escape") { setQ(null); return true; }
    return false;
  };

  /** 插入一个「@」并开始选人（给手机用户的按钮） */
  const start = () => {
    const el = ref.current;
    const pos = el?.selectionStart ?? value.length;
    const needSpace = pos > 0 && !/\s$/.test(value.slice(0, pos));
    const next = `${value.slice(0, pos)}${needSpace ? " " : ""}@${value.slice(pos)}`;
    setValue(next);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const p = pos + (needSpace ? 2 : 1);
      el.setSelectionRange(p, p);
    });
  };

  const popup = open ? (
    <ul className="mention-pop" role="listbox" aria-label="选择要提到的会员">
      {list.map((c, i) => (
        <li key={c.identity_id} role="option" aria-selected={i === idx}>
          <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => pick(c)}>
            <Avatar name={c.display_name} src={c.avatar_url} size={24} />
            <span className="ellipsis">{c.display_name}</span>
          </button>
        </li>
      ))}
    </ul>
  ) : null;

  return { detect, onKeyDown, popup, start, open };
}

// ── 未读消息数 ──────────────────────────────────────────────────
const EVT = "wkkw:notifications-changed";
export const notificationsChanged = () => window.dispatchEvent(new Event(EVT));

export function useUnreadCount() {
  const { me } = useSession();
  const [n, setN] = useState(0);
  const busy = useRef(false);
  useEffect(() => {
    if (!me) { setN(0); return; }
    const load = () => {
      if (busy.current || document.visibilityState === "hidden") return;
      busy.current = true;
      api<{ count: number }>("GET", "/notifications/unread-count")
        .then((r) => setN(r.data.count))
        .catch(() => undefined)
        .finally(() => { busy.current = false; });
    };
    load();
    const t = setInterval(load, 60_000);
    window.addEventListener(EVT, load);
    document.addEventListener("visibilitychange", load);
    return () => { clearInterval(t); window.removeEventListener(EVT, load); document.removeEventListener("visibilitychange", load); };
  }, [me]);
  return n;
}
