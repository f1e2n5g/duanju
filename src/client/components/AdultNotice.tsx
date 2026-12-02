import { useState } from "react";
import { useSession } from "../session";

/**
 * 限制级（成人文学）阅读提示。
 * - 「以后不要再提示」存在 localStorage，登录或退出登录时清除（即持续到下次重新登录）
 * - 未勾选时，仅本次浏览会话内对这本书不再重复提示
 */
const ACK_KEY = "wkkw.adult_ack";
const SESSION_KEY = "wkkw.adult_ack_novels";

export function clearAdultAck() {
  try {
    localStorage.removeItem(ACK_KEY);
    sessionStorage.removeItem(SESSION_KEY);
  } catch { /* ignore */ }
}

function sessionAcked(): string[] {
  try {
    const v = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function isAcked(novelId: string, owner: string): boolean {
  try {
    if (localStorage.getItem(ACK_KEY) === owner) return true;
  } catch { /* ignore */ }
  return sessionAcked().includes(novelId);
}

export function AdultNotice({ novelId, isAdult, onLeave }: { novelId: string; isAdult: boolean; onLeave: () => void }) {
  const { me } = useSession();
  const owner = me?.user_id ?? "guest";
  const [open, setOpen] = useState(() => isAdult && !isAcked(novelId, owner));
  const [dontAsk, setDontAsk] = useState(false);
  if (!isAdult || !open) return null;

  function accept() {
    try {
      if (dontAsk) localStorage.setItem(ACK_KEY, owner);
      sessionStorage.setItem(SESSION_KEY, JSON.stringify([...sessionAcked(), novelId].slice(-200)));
    } catch { /* ignore */ }
    setOpen(false);
  }

  return (
    <div className="adult-notice-backdrop" role="dialog" aria-modal="true" aria-labelledby="adult-notice-title">
      <div className="adult-notice">
        <div className="adult-notice-badge">18+</div>
        <h2 id="adult-notice-title">限制级内容提示</h2>
        <p>本作品已被标记为<b>限制级（成人文学）</b>，可能包含性或其他不适合未成年人阅读的内容。</p>
        <p className="muted">未满 18 周岁请立即离开。继续阅读即表示你已年满 18 周岁，并自愿浏览相关内容。</p>
        <label className="adult-notice-check">
          <input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />
          以后不要再提示（直到下次重新登录）
        </label>
        <div className="adult-notice-actions">
          <button className="btn ghost" onClick={onLeave}>离开</button>
          <button className="btn primary" onClick={accept}>我已满 18 岁，继续阅读</button>
        </div>
      </div>
    </div>
  );
}
