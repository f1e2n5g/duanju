import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { ApiError } from "../api";
import { useSession, type Me, type SiteBootstrap } from "../session";

export type GatedAction = "comment" | "submission" | "post" | "novel" | "card" | "ai";

const LABEL: Record<GatedAction, string> = { comment: "发表评论", submission: "投稿二创", post: "在贴吧发帖", novel: "投稿小说", card: "转赠票根", ai: "使用 AI 续写" };

/** 后台开启“需先完成邮箱验证”且当前会员未验证时为 true（工作人员不受限）；转赠票根固定要求 */
export function needsEmailVerification(site: SiteBootstrap | null, me: Me | null, action: GatedAction): boolean {
  if (!me || me.staff) return false;
  const flag =
    action === "card" || action === "ai"
      ? "on"
      : action === "comment"
      ? site?.features.comment_email_required
      : action === "post"
        ? site?.features.post_email_required
        : action === "novel"
          ? site?.features.novel_email_required
          : site?.features.submission_email_required;
  return flag === "on" && !(me.email && me.email_verified_at);
}

export function isEmailVerificationError(e: unknown): boolean {
  return e instanceof ApiError && e.code === "EMAIL_VERIFICATION_REQUIRED";
}

/** 提示会员先到“我的 › 账号设置”完成邮箱验证 */
export function EmailVerifyDialog({ action, onClose }: { action: GatedAction | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const nav = useNavigate();
  const { me } = useSession();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (action && !d.open) d.showModal();
    if (!action && d.open) d.close();
  }, [action]);
  const label = action ? LABEL[action] : "";
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="ev-title" onClick={(e) => e.stopPropagation()}>
      <h2 id="ev-title" style={{ marginTop: 0 }}>请先完成邮箱验证</h2>
      {me?.is_demo ? (
        <p>演示账号不能绑定邮箱，因此无法{label}。请注册正式账号后再试。</p>
      ) : (
        <p>
          本站要求完成邮箱验证后才能{label}。请到「我的 › 账号设置」绑定邮箱，输入邮件里的 6 位验证码即可完成，只需要 1 分钟。
        </p>
      )}
      <div className="row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
        <button className="btn ghost" type="button" onClick={() => ref.current?.close()}>稍后再说</button>
        {!me?.is_demo && (
          <button className="btn primary" type="button" onClick={() => { ref.current?.close(); nav("/settings/account#email"); }}>去验证邮箱</button>
        )}
      </div>
    </dialog>
  );
}
