import { Link } from "react-router";
import { QUIZ_EVENT, QUIZ_EVENT_1 } from "../../shared/quiz-event";

/** 站主预览新一届期间，入口仍显示上一届（让还有签纸 / 兑换券的会员能进去） */
const shown = () => (QUIZ_EVENT.ownerOnly ? QUIZ_EVENT_1 : QUIZ_EVENT);
/** 活动期间到签纸到期前显示入口 */
export const quizVisible = () => Date.now() < Date.parse(shown().ticketExpiresAt);
const live = () => { const e = shown(), n = Date.now(); return n >= Date.parse(e.startsAt) && n < Date.parse(e.endsAt); };

export function QuizBanner() {
  if (!quizVisible()) return null;
  const e = shown();
  return (
    <Link to="/quiz" className="card" style={{ display: "block", padding: 0, overflow: "hidden", textDecoration: "none", color: "inherit" }}>
      <img src="/quiz/hero-wide.webp" alt={e.title} style={{ display: "block", width: "100%", height: "auto" }} />
      <div className="row" style={{ justifyContent: "space-between", padding: "10px 14px" }}>
        <b>{e.title}</b>
        <span className="btn small primary">{live() ? "去答题 ›" : Date.now() < Date.parse(e.startsAt) ? "即将开始 ›" : "去撕签纸 ›"}</span>
      </div>
    </Link>
  );
}
