import { pushPendingNotifications } from "../routes/push";
import { finishSubmissions } from "../services/background-submission";
import { sendEmail } from "../providers/email";
import { loadSettings } from "../services/settings";
import type { Env } from "../env";
import { DAY, nowMs } from "../lib/time";
import { runDuePublications } from "../services/publish";
import { awardKpi } from "../services/kpi";
import { awardNovelActivity } from "../services/novel-points";
import { finalizeStaleContinuations } from "../services/ai-continue";
import { cleanupPendingPostMedia } from "../routes/post-media";
import { sampleOnline } from "../services/live";
import { runIpBlockJob } from "../services/ip-blocks";
import { runWeekly } from "../services/weekly";
import { runPolls } from "../services/polls";
import { cleanupPendingSiteMedia } from "../routes/site-media";
import { notifySupportDigest } from "../routes/support";
import { postContentFeed, refundExpiredRedpackets } from "../routes/chat-social";
import { runDueReleases } from "../services/releases";

/**
 * 定时任务（Cron，UTC，每 5 分钟）。每个任务有界、可重复执行（幂等）。
 * - 执行到期的排程发布（以 publish_at 判断）
 * - 媒体处理租约过期：退回队列或达到上限后标记失败
 * - 过期上传：abort multipart 并标记 expired；清理失败保留任务，下次重试
 * - 清理过期会话辅助数据
 */
export async function runScheduled(env: Env, scheduledTime: number) {
  const db = env.DB;
  const now = nowMs();
  const result: Record<string, number> = {};

  // 答题赏满分彩票：到点自动开奖（只开一次；没人打开页面也会开）
  try {
    const { lotteryDraw, resetPreviewData } = await import("../routes/quiz");
    // 正式开始：测试期间的统计与发奖纪录归零
    if (await resetPreviewData(db)) result.quiz_preview_reset = 1;
    const d = await lotteryDraw(db);
    if (d?.drawn_at && d.drawn_at >= now - 1000) result.quiz_lottery_drawn = d.tickets ?? 0;
  } catch (e) {
    console.error("quiz lottery draw failed", (e as Error).name);
  }

  if (new Date(scheduledTime).getUTCMinutes() % 30 === 0) {
    try {
      result.review_reminders = await notifyPendingReviews(env, now);
    } catch (e) {
      console.error("review reminder failed", (e as Error).name);
    }
    // 客服反馈：汇总寄给站长（立即模式寄送失败的也在这里补寄）
    try {
      result.support_notified = await notifySupportDigest(env, now);
    } catch (e) {
      console.error("support digest failed", (e as Error).name);
    }
  }
  // 投票：到期自动结算、发奖励与通知
  try {
    Object.assign(result, await runPolls(env, now));
  } catch (e) {
    console.error(JSON.stringify({ level: "error", job: "polls", message: String((e as Error)?.message ?? e).slice(0, 300) }));
  }
  await finishSubmissions(db);
  result.published = await runDuePublications(env);
  result.kpi_awarded = await awardKpi(env);
  // 每周必看：周五 17:30 结算、18:00 公告发积分（北京时间）
  try {
    Object.assign(result, await runWeekly(env, now));
  } catch (e) {
    console.error(JSON.stringify({ level: "error", job: "weekly", message: String((e as Error)?.message ?? e).slice(0, 300) }));
  }
  try {
    result.novel_points = await awardNovelActivity(env);
    result.ai_stale = await finalizeStaleContinuations(env);
  } catch (e) {
    console.error("novel points / ai sweep failed", (e as Error).name);
  }

  const [requeued, failed] = await db.batch([
    db.prepare(
      `UPDATE media_jobs SET status = 'queued', claimed_by = NULL, lease_until = NULL, error_code = 'LEASE_EXPIRED', updated_at = ?1
       WHERE status IN ('claimed','uploading') AND lease_until < ?1 AND attempts < max_attempts`,
    ).bind(now),
    db.prepare(
      `UPDATE media_jobs SET status = 'failed', lease_until = NULL, error_code = 'LEASE_EXPIRED', updated_at = ?1
       WHERE status IN ('claimed','uploading') AND lease_until < ?1 AND attempts >= max_attempts`,
    ).bind(now),
    db.prepare(
      `UPDATE media_versions SET processing_status = 'failed', failure_reason = 'LEASE_EXPIRED', updated_at = ?1
       WHERE processing_status = 'processing' AND job_id IN (SELECT id FROM media_jobs WHERE status IN ('queued','failed') AND error_code = 'LEASE_EXPIRED')`,
    ).bind(now),
  ]);
  result.media_requeued = requeued!.meta.changes;
  result.media_failed = failed!.meta.changes;

  const expired = await db
    .prepare(`SELECT id, object_key, multipart_upload_id FROM upload_sessions WHERE upload_status IN ('created','uploading') AND expires_at < ?1 LIMIT 50`)
    .bind(now)
    .all<{ id: string; object_key: string; multipart_upload_id: string | null }>();
  let cleaned = 0;
  for (const u of expired.results) {
    try {
      if (u.multipart_upload_id) await env.UPLOAD_BUCKET.resumeMultipartUpload(u.object_key, u.multipart_upload_id).abort();
      await db.prepare(`UPDATE upload_sessions SET upload_status = 'expired', updated_at = ?2 WHERE id = ?1`).bind(u.id, now).run();
      cleaned++;
    } catch {
      await db.prepare(`UPDATE upload_sessions SET failure_reason = 'abort_failed_retry_pending', updated_at = ?2 WHERE id = ?1`).bind(u.id, now).run();
    }
  }
  result.uploads_expired = cleaned;

  // 贴吧：上传后 24 小时仍未发帖的图片 / 音频
  try {
    result.post_media_cleaned = await cleanupPendingPostMedia(env, now);
    result.site_media_cleaned = await cleanupPendingSiteMedia(env, now);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", job: "post_media_cleanup", message: String((e as Error)?.message ?? e).slice(0, 300) }));
  }

  // 聊天积分红包：24 小时没领完的退回发红包的人
  try {
    result.redpackets_refunded = await refundExpiredRedpackets(env, now);
    result.chat_feed = await postContentFeed(env, now);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", job: "redpacket_refund", message: String((e as Error)?.message ?? e).slice(0, 300) }));
  }

  // 排程发布：贴图包 / 播客 / 小说到点上架、发官方群卡片、全体通知（在内容推送之后，避免重复发卡片）
  try {
    result.releases = await runDueReleases(env, now);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", job: "releases", message: String((e as Error)?.message ?? e).slice(0, 300) }));
  }

  // 即时在线人数：每 5 分钟记一笔样本（后台今日峰值与走势），清理过期回报
  try {
    result.online_now = await sampleOnline(env, now);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", job: "online_sample", message: String((e as Error)?.message ?? e).slice(0, 300) }));
  }

  // IP 自动封锁：按登录失败记录封锁、到期解封，并同步 Cloudflare 清单
  try {
    Object.assign(result, await runIpBlockJob(env, now));
  } catch (e) {
    console.error(JSON.stringify({ level: "error", job: "ip_block", message: String((e as Error)?.message ?? e).slice(0, 300) }));
  }

  // 登录记录保留 180 天（每个账号用过的 IP 汇总 user_ips 长期保留）
  const le = await db.prepare(`DELETE FROM login_events WHERE id IN (SELECT id FROM login_events WHERE created_at < ?1 LIMIT 2000)`).bind(now - 180 * DAY).run();
  result.login_events_purged = le.meta.changes;

  const [rl, idem, ch] = await db.batch([
    db.prepare(`DELETE FROM rate_limit_counters WHERE window_start < ?1`).bind(scheduledTime - DAY),
    db.prepare(`DELETE FROM idempotency_records WHERE expires_at < ?1 AND response_status IS NOT NULL`).bind(scheduledTime),
    db.prepare(`DELETE FROM mfa_challenges WHERE expires_at < ?1`).bind(scheduledTime - DAY),
  ]);
  result.rate_limit_counters = rl!.meta.changes;
  result.idempotency_records = idem!.meta.changes;
  result.mfa_challenges = ch!.meta.changes;

  console.log(JSON.stringify({ level: "info", job: "scheduled", scheduled_time: new Date(scheduledTime).toISOString(), result }));
  return result;
}

async function notifyPendingReviews(env: Env, now: number) {
  const { values } = await loadSettings(env.DB);
  const recipient = values["submissions.review_email"];
  if (!recipient) return 0;
  const claim = crypto.randomUUID();
  const claimed = await env.DB.prepare(`UPDATE content_revisions
    SET review_email_claim = ?, review_email_at = ?
    WHERE review_status = 'submitted' AND (review_email_at IS NULL OR
      (review_email_claim IS NOT NULL AND review_email_at < ?))
    AND content_id IN (SELECT id FROM contents WHERE kind = 'fan_work')`)
    .bind(claim, now, now - 25 * 60000).run();
  const count = claimed.meta.changes;
  if (!count) return 0;
  const link = new URL("/admin/submissions", env.PUBLIC_SITE_ORIGIN).href;
  const message = `有 ${count} 件二创投稿等待审核。`;
  await sendEmail(env, recipient, "二创作品待审核", message + "\n" + link,
    `<p>${message}</p><a href="${link}">前往后台审核</a>`);
  await env.DB.prepare("UPDATE content_revisions SET review_email_claim = NULL WHERE review_email_claim = ?").bind(claim).run();
  return count;
}
