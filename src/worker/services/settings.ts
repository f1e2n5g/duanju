import type { Context } from "hono";
import type { Actor, AppBindings, Env } from "../env";
import { AppError } from "../lib/http";
import { emailConfigured } from "../providers/email";
import { normalizeLogin } from "./users";
import { invalidateSeoCache } from "./seo";

/** 统计与广告 ID 的格式（只放行这些字元，防止写入任意脚本地址） */
const ANALYTICS_ID_RULES: Record<string, RegExp> = {
  "analytics.ga4_id": /^G-[A-Z0-9]{4,20}$/,
  "analytics.baidu_tongji_id": /^[a-f0-9]{32}$/,
  "analytics.clarity_id": /^[a-z0-9]{6,20}$/,
  "ads.adsense_client": /^ca-pub-\d{10,20}$/,
};

export const SETTING_DEFS = {
  "site.public_access": { label: "公开观看（未登录访客可浏览并观看标为公开的集数）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "站点" },
  "site.registration_mode": { label: "注册方式", type: "enum", values: ["invite_only", "open", "email_verified", "invite_code", "invite_link"], ownerOnly: true, perm: "settings.site", group: "站点" },
  "site.announcement": { label: "站点公告（顶部，最多 80 字）", type: "string", max: 80, ownerOnly: false, perm: "settings.site", group: "站点" },
  "security.admin_mfa_required": { label: "站主与超级管理员必须使用二次验证（验证器 App 验证码）登录后台；关闭时只用密码", type: "boolean", ownerOnly: true, perm: "settings.site", group: "后台安全" },
  "security.owner_email_reset_disabled": { label: "禁止在前台通过邮箱验证码重设站主密码（防撞库/误发）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "后台安全" },
  "playback.shortcut_guard": { label: "观看页屏蔽右键、F12、查看源码、另存为等快捷键（威慑性，不能完全阻止）", type: "boolean", ownerOnly: false, perm: "settings.site", group: "播放保护" },
  "community.comments_enabled": { label: "开放评论", type: "boolean", ownerOnly: false, perm: "settings.community", group: "社区" },
  "community.comment_review_mode": { label: "评论审核方式", type: "enum", values: ["pre_moderation", "post_moderation"], ownerOnly: false, perm: "settings.community", group: "社区" },
  "community.comment_require_email": { label: "发表评论需先完成邮箱验证（工作人员不受限）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "社区" },
  "community.posts_enabled": { label: "开放贴吧发帖（会员可发图文、音频帖）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "社区" },
  "community.post_review_mode": { label: "贴吧帖子审核方式", type: "enum", values: ["pre_moderation", "post_moderation"], ownerOnly: false, perm: "settings.community", group: "社区" },
  "community.post_require_email": { label: "贴吧发帖需先完成邮箱验证（工作人员不受限）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "社区" },
  "points.checkin_enabled": { label: "每日签到", type: "boolean", ownerOnly: false, perm: "settings.community", group: "社区" },
  "submissions.review_email": { label: "二创审核提醒邮箱（每半小时检查，留空关闭）", type: "string", max: 254, ownerOnly: true, perm: "settings.site", group: "二创投稿" },
  "submissions.enabled": { label: "开放粉丝投稿（二创）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "投稿门槛" },
  "submissions.require_email": { label: "投稿二创需先完成邮箱验证（工作人员不受限）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "投稿门槛" },
  "submissions.min_checkin_streak": { label: "投稿门槛：历史最长连续签到天数（0 = 不要求）", type: "int", min: 0, max: 60, ownerOnly: false, perm: "settings.community", group: "投稿门槛" },
  "submissions.min_completed_episodes": { label: "投稿门槛：看完的正片集数（0 = 不要求）", type: "int", min: 0, max: 200, ownerOnly: false, perm: "settings.community", group: "投稿门槛" },
  "submissions.min_watch_minutes": { label: "投稿门槛：累计观看分钟数（0 = 不要求）", type: "int", min: 0, max: 6000, ownerOnly: false, perm: "settings.community", group: "投稿门槛" },
  "kpi.weights": { label: "二创 KPI 计分权重（每项指标 × 权重）", type: "weights", ownerOnly: false, perm: "settings.community", group: "二创 KPI" },
  "kpi.tiers": { label: "二创 KPI 达标档位（分数达到即奖励积分，每档每件作品只奖励一次）", type: "tiers", ownerOnly: false, perm: "settings.community", group: "二创 KPI" },
  "limits.comment_interval_seconds": { label: "评论：两条之间至少间隔（秒，0 = 不限）", type: "int", min: 0, max: 3600, ownerOnly: false, perm: "settings.community", group: "频率限制（工作人员不受限）" },
  "limits.comment_per_hour": { label: "评论：每人每小时最多（条）", type: "int", min: 1, max: 1000, ownerOnly: false, perm: "settings.community", group: "频率限制（工作人员不受限）" },
  "limits.comment_per_day": { label: "评论：每人每天最多（条，北京时间零点重置）", type: "int", min: 1, max: 5000, ownerOnly: false, perm: "settings.community", group: "频率限制（工作人员不受限）" },
  "limits.submission_lv2": { label: "Lv.2 每日二创投稿总额", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "会员等级权益" },
  "limits.submission_lv3": { label: "Lv.3 每日二创投稿总额", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "会员等级权益" },
  "limits.submission_lv4": { label: "Lv.4 每日二创投稿总额", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "会员等级权益" },
  "limits.submission_lv5": { label: "Lv.5 每日二创投稿总额", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "会员等级权益" },
  "limits.submission_lv6": { label: "Lv.6 每日二创投稿总额", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "会员等级权益" },
  "limits.submission_per_day": { label: "投稿：每人每天最多新建（件）", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "频率限制（工作人员不受限）" },
  "limits.post_per_day": { label: "贴吧发帖：每人每天最多（篇）", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "频率限制（工作人员不受限）" },
  "limits.fan_upload_per_hour": { label: "投稿影片上传：每人每小时最多（次）", type: "int", min: 1, max: 200, ownerOnly: false, perm: "settings.community", group: "频率限制（工作人员不受限）" },
  "limits.fan_upload_per_day": { label: "投稿影片上传：每人每天最多（次）", type: "int", min: 1, max: 1000, ownerOnly: false, perm: "settings.community", group: "频率限制（工作人员不受限）" },
  "limits.max_active_uploads": { label: "影片上传：每人同时进行中的上传最多（个；中断 15 分钟无进度会自动释放名额）", type: "int", min: 1, max: 20, ownerOnly: false, perm: "settings.community", group: "频率限制（工作人员不受限）" },
  "rewards.enabled": { label: "开放积分商城（会员可用积分兑换官方表情包等）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "积分商城" },
  "points.fanwork_publish_reward": { label: "发布二创奖励：作品审核通过上架后奖励积分（每件一次，0 = 不奖励）", type: "int", min: 0, max: 10000, ownerOnly: false, perm: "settings.community", group: "积分商城" },
  "points.fanwork_reward_daily_max": { label: "发布二创奖励：每人每天最多奖励几件（北京时间零点重置）", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "积分商城" },
  "points.post_reward": { label: "贴吧发帖奖励：帖子公开后奖励积分（每篇一次，0 = 不奖励）", type: "int", min: 0, max: 1000, ownerOnly: false, perm: "settings.community", group: "贴吧互动积分" },
  "points.post_reward_daily_max": { label: "贴吧发帖奖励：每人每天最多奖励几篇", type: "int", min: 1, max: 50, ownerOnly: false, perm: "settings.community", group: "贴吧互动积分" },
  "points.comment_reward": { label: "贴吧回帖奖励：在别人的帖子下回复（公开、至少 5 个字）奖励积分（0 = 不奖励）", type: "int", min: 0, max: 100, ownerOnly: false, perm: "settings.community", group: "贴吧互动积分" },
  "points.comment_reward_daily_max": { label: "贴吧回帖奖励：每人每天最多奖励几条", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "贴吧互动积分" },
  "points.like_received_reward": { label: "被点赞奖励：帖子或贴吧回复每被一位会员点赞奖励积分（同一人只算一次，0 = 不奖励）", type: "int", min: 0, max: 100, ownerOnly: false, perm: "settings.community", group: "贴吧互动积分" },
  "points.like_received_daily_cap": { label: "被点赞奖励：每人每天最多获得（积分）", type: "int", min: 1, max: 1000, ownerOnly: false, perm: "settings.community", group: "贴吧互动积分" },
  "limits.new_account_wait_minutes": { label: "新注册账号需等待多少分钟后才能评论、投稿（0 = 不限）", type: "int", min: 0, max: 10080, ownerOnly: false, perm: "settings.community", group: "频率限制（工作人员不受限）" },
  "seo.indexing_enabled": { label: "允许搜索引擎收录首页、作品页与观看页（需同时开启「公开观看」；后台、个人页、社区一律不收录）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "搜索引擎（SEO）" },
  "seo.ai_crawlers": { label: "AI 爬虫", type: "enum", values: ["allow_all", "allow_search_only", "block_all"], ownerOnly: true, perm: "settings.site", group: "搜索引擎（SEO）" },
  "seo.site_description": { label: "网站简介（搜索结果里显示的描述，最多 120 字）", type: "string", max: 120, ownerOnly: false, perm: "settings.site", group: "搜索引擎（SEO）" },
  "seo.google_verification": { label: "Google Search Console 验证码（HTML 标记 content 里的那串，留空 = 不放）", type: "string", max: 100, ownerOnly: true, perm: "settings.site", group: "搜索引擎（SEO）" },
  "seo.baidu_verification": { label: "百度搜索资源平台验证码（HTML 标签 content 里的 codeva-…，留空 = 不放）", type: "string", max: 100, ownerOnly: true, perm: "settings.site", group: "搜索引擎（SEO）" },
  "seo.bing_verification": { label: "Bing 网站管理员工具验证码（msvalidate.01 的 content，留空 = 不放）", type: "string", max: 100, ownerOnly: true, perm: "settings.site", group: "搜索引擎（SEO）" },
  "analytics.ga4_id": { label: "Google Analytics 衡量 ID（G- 开头，留空 = 不启用）", type: "string", max: 40, ownerOnly: true, perm: "settings.site", group: "统计与广告" },
  "analytics.baidu_tongji_id": { label: "百度统计站点代码（hm.js? 后面那 32 位，留空 = 不启用）", type: "string", max: 40, ownerOnly: true, perm: "settings.site", group: "统计与广告" },
  "analytics.clarity_id": { label: "Microsoft Clarity 项目 ID（留空 = 不启用；录屏时一律遮住输入内容）", type: "string", max: 40, ownerOnly: true, perm: "settings.site", group: "统计与广告" },
  "ads.adsense_client": { label: "Google AdSense 发布商 ID（ca-pub- 开头，留空 = 不放广告；只在公开页面显示）", type: "string", max: 40, ownerOnly: true, perm: "settings.site", group: "统计与广告" },
  "auth.login_google": { label: "Google 登录（需先配置 Google 应用密钥才会显示）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "第三方登录" },
  "auth.login_line": { label: "LINE 登录（需先配置 LINE 应用密钥才会显示）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "第三方登录" },
  "auth.login_discord": { label: "Discord 登录（需先配置 Discord 应用密钥才会显示）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "第三方登录" },
  "auth.oauth_signup": { label: "允许用第三方账号直接注册新会员（邀请码 / 邀请链接模式下也不需要邀请码；「仅限邀请」模式下不生效；关闭时第三方账号只能登录已绑定的会员）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "第三方登录" },
  "profile.douyin_enabled": { label: "会员可在个人页绑定抖音主页（认证需工作人员人工核对）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "社区" },
  "profile.avatar_upload_enabled": { label: "会员可上传自定义头像（关闭后只能选用表情模板；已上传的头像照常显示，工作人员不受限）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "社区" },
  "novels.enabled": { label: "开放小说专区（书城、书架与阅读器）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "小说" },
  "novels.fan_publish_enabled": { label: "允许会员创作与投稿同人小说", type: "boolean", ownerOnly: false, perm: "settings.community", group: "小说" },
  "novels.review_mode": { label: "会员投稿小说及章节审核方式", type: "enum", values: ["pre_moderation", "post_moderation"], ownerOnly: false, perm: "settings.community", group: "小说" },
  "novels.require_email": { label: "投稿小说需先完成邮箱验证（工作人员不受限）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "小说" },
  "limits.novel_per_day": { label: "小说创作：普通会员每天最多新建（本，北京时间零点重置）", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "小说" },
  "points.novel_read_reward": { label: "阅读奖励：每天读满指定章数奖励积分（每章打开满 30 秒且读到 80%；每天一次，0 = 不奖励）", type: "int", min: 0, max: 100, ownerOnly: false, perm: "settings.community", group: "小说积分任务" },
  "points.novel_read_chapters": { label: "阅读奖励：每天需要读满几章", type: "int", min: 1, max: 20, ownerOnly: false, perm: "settings.community", group: "小说积分任务" },
  "points.novel_comment_reward": { label: "书评奖励：每条公开的书评（至少 10 个字）奖励积分（0 = 不奖励）", type: "int", min: 0, max: 100, ownerOnly: false, perm: "settings.community", group: "小说积分任务" },
  "points.novel_comment_daily_max": { label: "书评奖励：每人每天最多奖励几条", type: "int", min: 1, max: 50, ownerOnly: false, perm: "settings.community", group: "小说积分任务" },
  "points.novel_chapter_reward": { label: "同人小说章节奖励：会员章节审核通过公开后奖励积分（每章一次，0 = 不奖励）", type: "int", min: 0, max: 1000, ownerOnly: false, perm: "settings.community", group: "小说积分任务" },
  "points.novel_chapter_daily_max": { label: "同人小说章节奖励：每人每天最多奖励几章", type: "int", min: 1, max: 50, ownerOnly: false, perm: "settings.community", group: "小说积分任务" },
  "points.novel_chapter_min_chars": { label: "同人小说章节奖励：每章至少多少字才奖励", type: "int", min: 0, max: 20000, ownerOnly: false, perm: "settings.community", group: "小说积分任务" },
  "invite.member_codes_enabled": { label: "会员个人邀请码：会员可把自己的邀请码/链接发给好友，好友可用它注册（「邀请码」「邀请链接」注册方式下也有效；「仅限邀请」模式下不能注册）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "邀请好友" },
  "invite.member_registration_monthly_max": { label: "会员个人邀请码：每人每月最多可让几位好友注册", type: "int", min: 0, max: 1000, ownerOnly: true, perm: "settings.site", group: "邀请好友" },
  "points.invite_inviter_reward": { label: "邀请奖励：好友完成邮箱验证后，邀请人获得积分（0 = 不奖励）", type: "int", min: 0, max: 1000, ownerOnly: false, perm: "settings.community", group: "邀请好友" },
  "points.invite_invitee_reward": { label: "邀请奖励：被邀请的好友完成邮箱验证后获得积分（0 = 不奖励）", type: "int", min: 0, max: 1000, ownerOnly: false, perm: "settings.community", group: "邀请好友" },
  "points.invite_monthly_max": { label: "邀请奖励：每人每月最多奖励几位好友（同一网络注册的不计）", type: "int", min: 0, max: 100, ownerOnly: false, perm: "settings.community", group: "邀请好友" },
  "ai.continue_enabled": { label: "开放小说 AI 续写（需先在 Cloudflare 设置 DEEPSEEK_API_KEY）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "小说 AI 续写" },
  "ai.continue_model": { label: "AI 续写模型（Flash 便宜快速；Pro 文笔较好，费用约 3–4 倍）", type: "enum", values: ["deepseek-flash", "deepseek-v4-pro"], ownerOnly: true, perm: "settings.site", group: "小说 AI 续写" },
  "ai.continue_short_cost": { label: "短篇续写（约 1,500 字）每次扣积分", type: "int", min: 0, max: 10000, ownerOnly: false, perm: "settings.community", group: "小说 AI 续写" },
  "ai.continue_long_cost": { label: "中篇续写（约 3,000 字）每次扣积分", type: "int", min: 0, max: 10000, ownerOnly: false, perm: "settings.community", group: "小说 AI 续写" },
  "ai.continue_daily_max": { label: "每人每天最多续写几次（失败的不算）", type: "int", min: 1, max: 200, ownerOnly: false, perm: "settings.community", group: "小说 AI 续写" },
  "ai.continue_first_free": { label: "每位会员第一次续写免费", type: "boolean", ownerOnly: false, perm: "settings.community", group: "小说 AI 续写" },
  "ai.continue_daily_budget_cents": { label: "全站每日 AI 费用上限（美分，300 = 3 美元；达到后当天暂停续写；0 = 不限）", type: "int", min: 0, max: 1000000, ownerOnly: true, perm: "settings.site", group: "小说 AI 续写" },
  "tip.enabled": { label: "开启打赏支持（显示公众号二维码，引导到公众号文章赞赏）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "打赏支持" },
  "tip.account_name": { label: "公众号名称（会员可一键复制，到微信搜索；留空不显示）", type: "string", max: 30, ownerOnly: true, perm: "settings.site", group: "打赏支持" },
  "tip.message": { label: "打赏说明文案（最多 120 字）", type: "string", max: 120, ownerOnly: true, perm: "settings.site", group: "打赏支持" },
  "tip.article_url": { label: "打赏文章链接（只能填 https://mp.weixin.qq.com/ 开头的公众号文章；留空不显示）", type: "string", max: 300, ownerOnly: true, perm: "settings.site", group: "打赏支持" },
  "tip.show_watch": { label: "显示位置：短剧播放页右侧按钮列", type: "boolean", ownerOnly: true, perm: "settings.site", group: "打赏支持" },
  "tip.show_home": { label: "显示位置：首页顶部横幅（会员可关闭，7 天内不再出现）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "打赏支持" },
  "tip.show_me": { label: "显示位置：「我的」菜单", type: "boolean", ownerOnly: true, perm: "settings.site", group: "打赏支持" },
  "weekly.enabled": { label: "开启「wkkw 每周必看」：按后台排期的结算时间（默认每周五 18:00，北京时间）自动结算公布，并给上榜作者发积分", type: "boolean", ownerOnly: false, perm: "settings.community", group: "每周必看" },
  "weekly.size": { label: "每期上榜作品数", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "每周必看" },
  "weekly.min_views": { label: "上榜门槛：上周至少多少人观看（每位观众每天计一次，作者本人不计）", type: "int", min: 1, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看" },
  "weekly.max_per_author": { label: "同一位作者每期最多上榜几件作品", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "每周必看" },
  "weekly.reward_rank1": { label: "上榜积分：第 1 名（0 = 不奖励）", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看" },
  "weekly.reward_rank2_3": { label: "上榜积分：第 2–3 名", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看" },
  "weekly.reward_rank4_10": { label: "上榜积分：第 4–10 名", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看" },
  "weekly.reward_rank11_plus": { label: "上榜积分：第 11 名及以后", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看" },
  "weekly.posts_enabled": { label: "贴吧热帖榜：会员贴吧帖子也参加每周必看（与二创分开排名，同一时间结算）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "每周必看 · 贴吧热帖榜" },
  "weekly.post_size": { label: "贴吧榜每期上榜帖子数", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "每周必看 · 贴吧热帖榜" },
  "weekly.post_min_engaged": { label: "贴吧榜门槛：统计期内至少多少位会员点赞或评论（同一人只算一次，作者本人不计）", type: "int", min: 1, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 贴吧热帖榜" },
  "weekly.post_max_per_author": { label: "贴吧榜同一位作者每期最多上榜几帖", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "每周必看 · 贴吧热帖榜" },
  "weekly.post_exclude_staff": { label: "贴吧榜不统计工作人员（站主、管理员等）发的帖子", type: "boolean", ownerOnly: false, perm: "settings.community", group: "每周必看 · 贴吧热帖榜" },
  "weekly.post_reward_rank1": { label: "贴吧榜积分：第 1 名（0 = 不奖励）", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 贴吧热帖榜" },
  "weekly.post_reward_rank2_3": { label: "贴吧榜积分：第 2–3 名", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 贴吧热帖榜" },
  "weekly.post_reward_rank4_10": { label: "贴吧榜积分：第 4–10 名", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 贴吧热帖榜" },
  "weekly.post_reward_rank11_plus": { label: "贴吧榜积分：第 11 名及以后", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 贴吧热帖榜" },
  "weekly.podcasts_enabled": { label: "播客热播榜：播客也参加每周必看（不限主题，按统计期内收听人次排名，与二创同一时间结算）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "每周必看 · 播客热播榜" },
  "weekly.podcast_size": { label: "播客榜每期上榜节目数", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "每周必看 · 播客热播榜" },
  "weekly.podcast_min_plays": { label: "播客榜门槛：统计期内至少多少人次收听（同一听众每天每期算一次，作者本人不计）", type: "int", min: 1, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 播客热播榜" },
  "weekly.podcast_max_per_author": { label: "播客榜同一位作者每期最多上榜几期节目", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "每周必看 · 播客热播榜" },
  "weekly.podcast_exclude_staff": { label: "播客榜不统计工作人员发表的节目", type: "boolean", ownerOnly: false, perm: "settings.community", group: "每周必看 · 播客热播榜" },
  "weekly.podcast_reward_rank1": { label: "播客榜积分：第 1 名（0 = 不奖励）", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 播客热播榜" },
  "weekly.podcast_reward_rank2_3": { label: "播客榜积分：第 2–3 名", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 播客热播榜" },
  "weekly.podcast_reward_rank4_10": { label: "播客榜积分：第 4–10 名", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 播客热播榜" },
  "weekly.podcast_reward_rank11_plus": { label: "播客榜积分：第 11 名及以后", type: "int", min: 0, max: 100000, ownerOnly: false, perm: "settings.community", group: "每周必看 · 播客热播榜" },
  "podcasts.publish_enabled": { label: "开放会员发表播客（关闭后只有工作人员能发表，已发表的照常收听）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "播客" },
  "points.podcast_publish_reward": { label: "发表播客奖励：每期奖励积分（发表即发，每期一次；0 = 不奖励）", type: "int", min: 0, max: 10000, ownerOnly: false, perm: "settings.community", group: "播客" },
  "points.podcast_reward_daily_max": { label: "发表播客奖励：每人每天最多奖励几期（北京时间零点重置）", type: "int", min: 1, max: 100, ownerOnly: false, perm: "settings.community", group: "播客" },
  "chatpts.enabled": { label: "开启聊天室积分（有效发言、被回应、晒卡沾欧气、贴图连击、积分雨）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.min_chars": { label: "有效发言：至少几个字（纯表情、纯数字或标点、和自己最近 5 条重复的都不算）", type: "int", min: 1, max: 50, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.cooldown_seconds": { label: "有效发言：同一人多少秒内最多算一次", type: "int", min: 0, max: 3600, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.msg_reward": { label: "有效发言：每次积分（0 = 不奖励）", type: "int", min: 0, max: 100, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.msg_daily_max": { label: "有效发言：每人每天最多拿几分", type: "int", min: 0, max: 1000, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.recognized_reward": { label: "被认可：消息被别人表情回应或引用回复，作者得几分", type: "int", min: 0, max: 100, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.recognized_daily_max": { label: "被认可：每人每天最多拿几分", type: "int", min: 0, max: 1000, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.pair_daily_max": { label: "防互刷：同一个人每天最多帮你加几次分", type: "int", min: 1, max: 20, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.cheer_reward": { label: "晒卡：别人点「沾欧气」，点的人得几分", type: "int", min: 0, max: 100, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.cheer_daily_max": { label: "晒卡：沾欧气每人每天最多拿几分", type: "int", min: 0, max: 1000, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.showcase_max": { label: "晒卡：晒卡的人每张卡最多拿几分（每个沾欧气 +1）", type: "int", min: 0, max: 1000, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.golden_start_hour": { label: "黄金热聊时段：开始（北京时间几点，0–23）", type: "int", min: 0, max: 23, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.golden_end_hour": { label: "黄金热聊时段：结束（北京时间几点，不含；和开始相同 = 关闭）", type: "int", min: 0, max: 24, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.golden_multiplier_pct": { label: "黄金热聊时段：有效发言积分倍率（%，200 = 两倍；每日上限照算）", type: "int", min: 100, max: 500, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.rain_enabled": { label: "官方群积分雨：热度条满了自动下积分雨", type: "boolean", ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.rain_threshold": { label: "积分雨：官方群 1 小时内累计多少条有效发言触发", type: "int", min: 5, max: 10000, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.rain_points": { label: "积分雨：每场总积分（系统发，不扣任何人）", type: "int", min: 1, max: 10000, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.rain_count": { label: "积分雨：每场几个红包（只有最近 15 分钟有效发言的人能抢）", type: "int", min: 1, max: 200, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.rain_daily_max": { label: "积分雨：每个官方群每天最多几场", type: "int", min: 0, max: 48, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.combo_reward": { label: "贴图连击：30 秒内 5 位不同会员连发同一套贴图，每位参与者得几分", type: "int", min: 0, max: 100, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.combo_daily_max": { label: "贴图连击：每人每天最多拿几次", type: "int", min: 0, max: 50, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.redpacket_fee_pct": { label: "会员发积分红包手续费（%，另外扣、直接销毁；0 = 不收）", type: "int", min: 0, max: 30, ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "chatpts.feed_enabled": { label: "新内容推送：新播客、新的贴吧热帖自动发到官方群", type: "boolean", ownerOnly: false, perm: "settings.community", group: "聊天室积分" },
  "support.enabled": { label: "开放「联系客服」：会员可在「我的」里反映问题并上传截图", type: "boolean", ownerOnly: false, perm: "settings.community", group: "客服反馈" },
  "support.guest_allowed": { label: "没登录的访客也能提交（登录不了、注册失败时用；需留联系邮箱并通过人机验证）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "客服反馈" },
  "support.notify_email": { label: "新反馈通知邮箱（站长信箱；留空 = 不寄信，只在后台查看）", type: "string", max: 254, ownerOnly: true, perm: "settings.site", group: "客服反馈" },
  "support.notify_mode": { label: "寄信方式：instant = 每条新反馈立即寄出；digest30 = 每半小时汇总一封（同二创审核提醒）", type: "enum", values: ["instant", "digest30"], ownerOnly: true, perm: "settings.site", group: "客服反馈" },
  "polls.enabled": { label: "开启投票系统（投票中心、各页面挂载的投票）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "投票" },
  "polls.member_post_polls": { label: "会员发贴吧帖子时可附投票（简易版：只有免费票，不能用积分加票，不发奖励）", type: "boolean", ownerOnly: false, perm: "settings.community", group: "投票" },
  "polls.vote_reward_daily_max": { label: "投票送积分：每人每天最多从投票获得多少积分（所有投票合计；0 = 全站不送）", type: "int", min: 0, max: 10000, ownerOnly: false, perm: "settings.community", group: "投票" },
  "tts.enabled": { label: "小说 AI 朗读：阅读页显示「听书」，可播放已生成的整章朗读（阿里云 CosyVoice）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "小说 AI 朗读" },
  "tts.voice": { label: "朗读音色（更换后，新生成的章节使用新音色；已生成的保留）", type: "enum", values: ["longxiu_v3", "longsanshu_v3", "longnan_v3", "longyichen_v3", "longyue_v3", "longmiao_v3", "longyuan_v3", "longwanjun_v3"], ownerOnly: true, perm: "settings.site", group: "小说 AI 朗读" },
  "tts.reader_generate": { label: "读者点「听书」时可自动生成还没有朗读的章节（关闭 = 只有工作人员能生成）", type: "boolean", ownerOnly: true, perm: "settings.site", group: "小说 AI 朗读" },
  "tts.daily_char_budget": { label: "每日合成上限（阿里云计费字符，汉字算 2 个；约 1 万字符 = 1 元；0 = 暂停生成）", type: "int", min: 0, max: 10000000, ownerOnly: true, perm: "settings.site", group: "小说 AI 朗读" },
} as const;

export type SettingKey = keyof typeof SETTING_DEFS;
export const KPI_METRICS = ["views", "likes", "comments", "shares", "follows"] as const;
export type KpiWeights = Record<(typeof KPI_METRICS)[number], number>;
export interface KpiTier { score: number; points: number }

export interface SiteSettings {
  "site.public_access": boolean;
  "site.registration_mode": "invite_only" | "open" | "email_verified" | "invite_code" | "invite_link";
  "site.announcement": string;
  "security.admin_mfa_required": boolean;
  "security.owner_email_reset_disabled": boolean;
  "playback.shortcut_guard": boolean;
  "community.comments_enabled": boolean;
  "community.comment_review_mode": "pre_moderation" | "post_moderation";
  "community.comment_require_email": boolean;
  "community.posts_enabled": boolean;
  "community.post_review_mode": "pre_moderation" | "post_moderation";
  "community.post_require_email": boolean;
  "points.checkin_enabled": boolean;
  "submissions.review_email": string;
  "submissions.enabled": boolean;
  "submissions.require_email": boolean;
  "submissions.min_checkin_streak": number;
  "submissions.min_completed_episodes": number;
  "submissions.min_watch_minutes": number;
  "kpi.weights": KpiWeights;
  "kpi.tiers": KpiTier[];
  "limits.comment_interval_seconds": number;
  "limits.comment_per_hour": number;
  "limits.comment_per_day": number;
  "limits.submission_lv2": number;
  "limits.submission_lv3": number;
  "limits.submission_lv4": number;
  "limits.submission_lv5": number;
  "limits.submission_lv6": number;
  "limits.submission_per_day": number;
  "limits.post_per_day": number;
  "limits.fan_upload_per_hour": number;
  "limits.fan_upload_per_day": number;
  "limits.max_active_uploads": number;
  "limits.new_account_wait_minutes": number;
  "rewards.enabled": boolean;
  "points.fanwork_publish_reward": number;
  "points.fanwork_reward_daily_max": number;
  "points.post_reward": number;
  "points.post_reward_daily_max": number;
  "points.comment_reward": number;
  "points.comment_reward_daily_max": number;
  "points.like_received_reward": number;
  "points.like_received_daily_cap": number;
  "seo.indexing_enabled": boolean;
  "seo.ai_crawlers": "allow_all" | "allow_search_only" | "block_all";
  "seo.site_description": string;
  "seo.google_verification": string;
  "seo.baidu_verification": string;
  "seo.bing_verification": string;
  "analytics.ga4_id": string;
  "analytics.baidu_tongji_id": string;
  "analytics.clarity_id": string;
  "ads.adsense_client": string;
  "auth.login_google": boolean;
  "auth.login_line": boolean;
  "auth.login_discord": boolean;
  "auth.oauth_signup": boolean;
  "profile.douyin_enabled": boolean;
  "profile.avatar_upload_enabled": boolean;
  "novels.enabled": boolean;
  "novels.fan_publish_enabled": boolean;
  "novels.review_mode": "pre_moderation" | "post_moderation";
  "novels.require_email": boolean;
  "limits.novel_per_day": number;
  "points.novel_read_reward": number;
  "points.novel_read_chapters": number;
  "points.novel_comment_reward": number;
  "points.novel_comment_daily_max": number;
  "points.novel_chapter_reward": number;
  "points.novel_chapter_daily_max": number;
  "points.novel_chapter_min_chars": number;
  "invite.member_codes_enabled": boolean;
  "invite.member_registration_monthly_max": number;
  "points.invite_inviter_reward": number;
  "points.invite_invitee_reward": number;
  "points.invite_monthly_max": number;
  "ai.continue_enabled": boolean;
  "ai.continue_model": "deepseek-flash" | "deepseek-v4-pro";
  "ai.continue_short_cost": number;
  "ai.continue_long_cost": number;
  "ai.continue_daily_max": number;
  "ai.continue_first_free": boolean;
  "ai.continue_daily_budget_cents": number;
  "tip.enabled": boolean;
  "tip.account_name": string;
  "tip.message": string;
  "tip.article_url": string;
  "tip.show_watch": boolean;
  "tip.show_home": boolean;
  "tip.show_me": boolean;
  "weekly.enabled": boolean;
  "weekly.size": number;
  "weekly.min_views": number;
  "weekly.max_per_author": number;
  "weekly.reward_rank1": number;
  "weekly.reward_rank2_3": number;
  "weekly.reward_rank4_10": number;
  "weekly.reward_rank11_plus": number;
  "weekly.posts_enabled": boolean;
  "weekly.post_size": number;
  "weekly.post_min_engaged": number;
  "weekly.post_max_per_author": number;
  "weekly.post_exclude_staff": boolean;
  "weekly.post_reward_rank1": number;
  "weekly.post_reward_rank2_3": number;
  "weekly.post_reward_rank4_10": number;
  "weekly.post_reward_rank11_plus": number;
  "weekly.podcasts_enabled": boolean;
  "weekly.podcast_size": number;
  "weekly.podcast_min_plays": number;
  "weekly.podcast_max_per_author": number;
  "weekly.podcast_exclude_staff": boolean;
  "weekly.podcast_reward_rank1": number;
  "weekly.podcast_reward_rank2_3": number;
  "weekly.podcast_reward_rank4_10": number;
  "weekly.podcast_reward_rank11_plus": number;
  "podcasts.publish_enabled": boolean;
  "points.podcast_publish_reward": number;
  "points.podcast_reward_daily_max": number;
  "chatpts.enabled": boolean; "chatpts.min_chars": number; "chatpts.cooldown_seconds": number; "chatpts.msg_reward": number; "chatpts.msg_daily_max": number;
  "chatpts.recognized_reward": number; "chatpts.recognized_daily_max": number; "chatpts.pair_daily_max": number;
  "chatpts.cheer_reward": number; "chatpts.cheer_daily_max": number; "chatpts.showcase_max": number;
  "chatpts.golden_start_hour": number; "chatpts.golden_end_hour": number; "chatpts.golden_multiplier_pct": number;
  "chatpts.rain_enabled": boolean; "chatpts.rain_threshold": number; "chatpts.rain_points": number; "chatpts.rain_count": number; "chatpts.rain_daily_max": number;
  "chatpts.combo_reward": number; "chatpts.combo_daily_max": number; "chatpts.redpacket_fee_pct": number; "chatpts.feed_enabled": boolean;
  "support.enabled": boolean;
  "support.guest_allowed": boolean;
  "support.notify_email": string;
  "support.notify_mode": "instant" | "digest30";
  "polls.enabled": boolean;
  "polls.member_post_polls": boolean;
  "polls.vote_reward_daily_max": number;
  "tts.enabled": boolean;
  "tts.voice": string;
  "tts.reader_generate": boolean;
  "tts.daily_char_budget": number;
  /** 后台上传的二维码（不在设置页显示；由 /admin/tip/qr 维护） */
  "tip.qr"?: TipQr | null;
}
export interface TipQr { key: string; mime: string; size: number; v: string }

/** 数据库缺行时的默认值（迁移会写入同样的值；此处只防御缺失） */
const DEFAULTS: Partial<SiteSettings> = {
  "limits.comment_interval_seconds": 10,
  "limits.comment_per_hour": 30,
  "limits.comment_per_day": 100,
  "limits.submission_lv2": 4,
  "limits.submission_lv3": 6,
  "limits.submission_lv4": 10,
  "limits.submission_lv5": 15,
  "limits.submission_lv6": 20,
  "limits.submission_per_day": 3,
  "limits.fan_upload_per_hour": 10,
  "limits.fan_upload_per_day": 20,
  "limits.max_active_uploads": 2,
  "limits.new_account_wait_minutes": 0,
  "community.comment_require_email": false,
  "submissions.review_email": "",
  "submissions.require_email": false,
  "community.posts_enabled": true,
  "community.post_review_mode": "pre_moderation",
  "community.post_require_email": false,
  "limits.post_per_day": 3,
  "security.admin_mfa_required": false,
  "security.owner_email_reset_disabled": true,
  "rewards.enabled": true,
  "points.fanwork_publish_reward": 20,
  "points.fanwork_reward_daily_max": 3,
  "points.post_reward": 5,
  "points.post_reward_daily_max": 3,
  "points.comment_reward": 1,
  "points.comment_reward_daily_max": 5,
  "points.like_received_reward": 1,
  "points.like_received_daily_cap": 20,
  "seo.indexing_enabled": false,
  "seo.ai_crawlers": "allow_all",
  "seo.site_description": "",
  "seo.google_verification": "",
  "seo.baidu_verification": "",
  "seo.bing_verification": "",
  "analytics.ga4_id": "",
  "analytics.baidu_tongji_id": "",
  "analytics.clarity_id": "",
  "ads.adsense_client": "",
  "auth.login_google": true,
  "auth.login_line": true,
  "auth.login_discord": true,
  "auth.oauth_signup": true,
  "profile.douyin_enabled": true,
  "profile.avatar_upload_enabled": true,
  "novels.enabled": true,
  "novels.fan_publish_enabled": true,
  "novels.review_mode": "pre_moderation",
  "novels.require_email": false,
  "limits.novel_per_day": 5,
  "points.novel_read_reward": 2,
  "points.novel_read_chapters": 3,
  "points.novel_comment_reward": 1,
  "points.novel_comment_daily_max": 3,
  "points.novel_chapter_reward": 10,
  "points.novel_chapter_daily_max": 2,
  "points.novel_chapter_min_chars": 1000,
  "invite.member_codes_enabled": true,
  "invite.member_registration_monthly_max": 10,
  "points.invite_inviter_reward": 30,
  "points.invite_invitee_reward": 10,
  "points.invite_monthly_max": 5,
  "ai.continue_enabled": true,
  "ai.continue_model": "deepseek-flash",
  "ai.continue_short_cost": 10,
  "ai.continue_long_cost": 18,
  "ai.continue_daily_max": 10,
  "ai.continue_first_free": true,
  "ai.continue_daily_budget_cents": 0,
  "tip.enabled": true,
  "tip.account_name": "",
  "tip.message": "喜欢武凯凯武？关注公众号，在文章底部点「赞赏」支持作者～",
  "tip.article_url": "",
  "tip.show_watch": true,
  "tip.show_home": true,
  "tip.show_me": true,
  "weekly.enabled": true,
  "weekly.size": 20,
  "weekly.min_views": 3,
  "weekly.max_per_author": 3,
  "weekly.reward_rank1": 200,
  "weekly.reward_rank2_3": 120,
  "weekly.reward_rank4_10": 60,
  "weekly.reward_rank11_plus": 30,
  "weekly.posts_enabled": true,
  "weekly.post_size": 10,
  "weekly.post_min_engaged": 3,
  "weekly.post_max_per_author": 2,
  "weekly.post_exclude_staff": false,
  "weekly.post_reward_rank1": 100,
  "weekly.post_reward_rank2_3": 60,
  "weekly.post_reward_rank4_10": 30,
  "weekly.post_reward_rank11_plus": 10,
  "weekly.podcasts_enabled": true,
  "weekly.podcast_size": 10,
  "weekly.podcast_min_plays": 3,
  "weekly.podcast_max_per_author": 2,
  "weekly.podcast_exclude_staff": false,
  "weekly.podcast_reward_rank1": 100,
  "weekly.podcast_reward_rank2_3": 60,
  "weekly.podcast_reward_rank4_10": 30,
  "weekly.podcast_reward_rank11_plus": 10,
  "podcasts.publish_enabled": true,
  "points.podcast_publish_reward": 10,
  "points.podcast_reward_daily_max": 1,
  "chatpts.enabled": true, "chatpts.min_chars": 5, "chatpts.cooldown_seconds": 60, "chatpts.msg_reward": 1, "chatpts.msg_daily_max": 10,
  "chatpts.recognized_reward": 1, "chatpts.recognized_daily_max": 10, "chatpts.pair_daily_max": 2,
  "chatpts.cheer_reward": 1, "chatpts.cheer_daily_max": 5, "chatpts.showcase_max": 10,
  "chatpts.golden_start_hour": 20, "chatpts.golden_end_hour": 22, "chatpts.golden_multiplier_pct": 200,
  "chatpts.rain_enabled": true, "chatpts.rain_threshold": 80, "chatpts.rain_points": 100, "chatpts.rain_count": 10, "chatpts.rain_daily_max": 3,
  "chatpts.combo_reward": 2, "chatpts.combo_daily_max": 3, "chatpts.redpacket_fee_pct": 0, "chatpts.feed_enabled": true,
  "support.enabled": true,
  "support.guest_allowed": true,
  "support.notify_email": "",
  "support.notify_mode": "instant",
  "polls.enabled": true,
  "polls.member_post_polls": true,
  "polls.vote_reward_daily_max": 20,
  "tts.enabled": true,
  "tts.voice": "longxiu_v3",
  "tts.reader_generate": false,
  "tts.daily_char_budget": 300000,
};

export async function loadSettings(db: D1Database): Promise<{ values: SiteSettings; versions: Record<string, number> }> {
  const rows = await db.prepare(`SELECT key, value_json, version FROM site_settings`).all<{ key: string; value_json: string; version: number }>();
  const values = { ...DEFAULTS } as Record<string, unknown>;
  const versions: Record<string, number> = {};
  for (const r of rows.results) {
    values[r.key] = JSON.parse(r.value_json);
    versions[r.key] = r.version;
  }
  return { values: values as unknown as SiteSettings, versions };
}

export function validateSetting(env: Env, key: string, value: unknown): unknown {
  if (!(key in SETTING_DEFS)) throw new AppError("VALIDATION_FAILED", { reason: "unknown_setting" });
  const def = SETTING_DEFS[key as SettingKey] as { type: string; values?: readonly string[]; max?: number; min?: number };
  const bad = (reason: string) => new AppError("VALIDATION_FAILED", { reason });
  switch (def.type) {
    case "boolean":
      if (typeof value !== "boolean") throw bad("boolean_required");
      break;
    case "enum":
      if (typeof value !== "string" || !def.values!.includes(value)) throw bad("invalid_value");
      if (key === "site.registration_mode" && value === "email_verified" && !emailConfigured(env)) throw new AppError("DEPENDENCY_NOT_READY", { service: "email", message: "邮件服务尚未接入（需要先绑定自有域名并开通 Cloudflare Email Service）" });
      break;
    case "string":
      // 站长平台验证码：允许直接贴整段 <meta … content="xxx" />，只取出 content 的值
      if ((key === "seo.google_verification" || key === "seo.baidu_verification" || key === "seo.bing_verification") && typeof value === "string") {
        const mm = /content\s*=\s*["']([^"']*)["']/i.exec(value);
        if (mm) value = mm[1]!;
      }
      if ((key === "submissions.review_email" || key === "support.notify_email") && value !== "" && (typeof value !== "string" || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(value))) throw bad("invalid_email");
      if (typeof value !== "string" || [...value].length > (def.max ?? 200)) throw bad("invalid_text");
      if (/[<>]/.test(value)) throw bad("no_html");
      if (key in ANALYTICS_ID_RULES) {
        const v = value.trim();
        if (v && !ANALYTICS_ID_RULES[key]!.test(v)) throw bad("invalid_analytics_id");
        return v;
      }
      if (key === "seo.google_verification" || key === "seo.baidu_verification" || key === "seo.bing_verification") {
        // 只收字母数字与 - _ .，防止写入任意标记
        const v = value.trim();
        if (v && !/^[A-Za-z0-9_.-]{6,100}$/.test(v)) throw bad("invalid_verification_code");
        return v;
      }
      if (key === "seo.site_description") return value.replace(/\s+/g, " ").trim();
      if (key === "tip.article_url") {
        const v = value.trim();
        if (v === "") return v;
        let u: URL;
        try { u = new URL(v); } catch { throw bad("invalid_url"); }
        if (u.protocol !== "https:" || u.hostname !== "mp.weixin.qq.com") throw new AppError("VALIDATION_FAILED", { reason: "tip_url_not_wechat", user_message: "只能填微信公众号文章链接（https://mp.weixin.qq.com/ 开头）" });
        return u.toString();
      }
      if (key === "tip.account_name" || key === "tip.message") return value.trim();
      break;
    case "int":
      if (typeof value !== "number" || !Number.isInteger(value) || value < (def.min ?? 0) || value > (def.max ?? 1e6)) throw bad("invalid_number");
      break;
    case "weights": {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("invalid_weights");
      const keys = Object.keys(value);
      if (keys.length !== KPI_METRICS.length || !KPI_METRICS.every((k) => keys.includes(k))) throw bad("weights_keys");
      for (const k of KPI_METRICS) {
        const n = (value as Record<string, unknown>)[k];
        if (typeof n !== "number" || n < 0 || n > 1000 || !Number.isFinite(n)) throw bad("weight_range");
      }
      break;
    }
    case "tiers": {
      if (!Array.isArray(value) || value.length > 10) throw bad("invalid_tiers");
      let prev = 0;
      for (const t of value as KpiTier[]) {
        if (!t || typeof t.score !== "number" || typeof t.points !== "number" || Object.keys(t).length !== 2) throw bad("tier_shape");
        if (!Number.isInteger(t.score) || !Number.isInteger(t.points) || t.score <= prev || t.points < 1 || t.points > 10000) throw bad("tier_order_or_range");
        prev = t.score;
      }
      break;
    }
  }
  return value;
}

/** 观众访问门槛：登录用户，或站点开启公开观看时的匿名访客 */
// 公开观看开关在每个实例内缓存 10 秒（观众每个请求都会读取；人多时省下大量数据库往返）。
// 本实例修改设置时立即失效；其他实例最迟 10 秒后生效。
const PUBLIC_ACCESS_TTL_MS = 10_000;
let publicAccessCache: { value: boolean; at: number } | null = null;
export function invalidateSettingsCache() {
  publicAccessCache = null;
  invalidateSeoCache();
}

export async function viewerAccess(c: Context<AppBindings>): Promise<{ actor: Actor | null; publicAccess: boolean }> {
  const actor = c.get("actor");
  const now = Date.now();
  let publicAccess: boolean;
  if (publicAccessCache && now - publicAccessCache.at < PUBLIC_ACCESS_TTL_MS && now >= publicAccessCache.at) publicAccess = publicAccessCache.value;
  else {
    const r = await c.env.DB.prepare(`SELECT value_json FROM site_settings WHERE key = 'site.public_access'`).first<{ value_json: string }>();
    publicAccess = r?.value_json === "true";
    publicAccessCache = { value: publicAccess, at: now };
  }
  if (!actor && !publicAccess) throw new AppError("AUTH_REQUIRED");
  return { actor, publicAccess };
}
