// 唯一权限注册表（规格 02 §3.1、05 §8.2、06 §2）。接口与后台菜单共用此来源。
// 取值含义：
//   all      默认允许（全站）
//   scope    仅限角色范围内的剧集
//   addon    需单独授予 permission_grants 并记录
//   request  只能建立申请
//   readonly 只读，不含导出和敏感原始数据
//   own      仅本人相关
//   limited  允许但受限额配置约束
//   summary  必要摘要（脱敏）
//   special  专门授权（等同 addon，但需更高审批）
//   -        禁止（不写入表）

export const ROLE_KEYS = [
  "owner",
  "superadmin",
  "content_editor",
  "reviewer",
  "intake_reviewer",
  "community_moderator",
  "support",
  "auditor",
  "event_operator",
  "novel_editor",
  "podcast_operator",
] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];

export const ROLE_LABELS: Record<RoleKey, string> = {
  owner: "站主",
  superadmin: "超级管理员",
  content_editor: "内容编辑（小编）",
  reviewer: "内容审核员",
  intake_reviewer: "投稿审核员",
  community_moderator: "社区管理员",
  support: "客服",
  auditor: "审计员",
  event_operator: "活动运营",
  novel_editor: "小说编辑",
  podcast_operator: "播客/听书运营",
};

/** 角色职责说明（后台“权限责任表”展示用） */
export const ROLE_DUTIES: Record<RoleKey, { summary: string; duties: string[]; not_allowed: string[] }> = {
  owner: {
    summary: "平台所有权与最终管理责任；至少保留一位",
    duties: ["任命或撤换超级管理员、站主", "注册方式、公开观看等站点级开关", "附加权限的最终授予", "正式开放与上线材料"],
    not_allowed: ["绕过最后一位站主保护", "自己审核自己提交的内容"],
  },
  superadmin: {
    summary: "日常运营总管",
    duties: ["管理小编、审核员、社区管理员、客服、审计员", "作品、首页、社区规则与站点公开资料", "会员管理与注销"],
    not_allowed: ["任命或撤换站主、超级管理员", "未经站主附加授权修改播放保护、支付与服务配置"],
  },
  content_editor: {
    summary: "按剧集负责官方内容的上架准备",
    duties: ["编辑官方草稿、上传素材", "送审、编排首页与公告草稿", "发布官方动态"],
    not_allowed: ["审核或发布自己的内容（发布需附加授权）", "管理会员或工作人员"],
  },
  reviewer: {
    summary: "按剧集审核官方版本与二创投稿",
    duties: ["审核官方版本", "审核二创投稿", "预览未发布版本"],
    not_allowed: ["编辑官方草稿", "发布或下架（需附加授权）"],
  },
  intake_reviewer: { summary: "查看二创投稿、审核送审作品及处理二创举报", duties: ["预览待审二创", "通过并发布、要求修改或退回", "处理二创举报、下架已发布二创"], not_allowed: ["审核贴吧、小说或官方作品", "彻底删除作品或处理贴吧举报"] },
  community_moderator: {
    summary: "维护评论区与社区秩序",
    duties: ["审核、隐藏、置顶评论与社区帖子", "处理举报", "禁言普通会员（最多 7 天）"],
    not_allowed: ["停用会员账号（只能申请）", "处理工作人员账号", "审核二创（需附加授权）"],
  },
  support: {
    summary: "客服：查看必要的会员资料并提出申请",
    duties: ["查看会员必要资料（脱敏）", "申请补分、退款"],
    not_allowed: ["直接调整积分或退款", "查看完整个人资料与 IP"],
  },
  auditor: {
    summary: "只读查核业务与操作记录",
    duties: ["查看操作审计", "只读查看会员、工作人员角色与设置"],
    not_allowed: ["任何修改操作", "导出敏感数据（需专门授权）"],
  },
  event_operator: {
    summary: "负责站内活动与积分玩法",
    duties: ["每周必看排期、审核候选与结算", "答题赏统计", "投票活动", "积分商城商品与兑换核销", "票根盲盒、合成配方与纸星星商店"],
    not_allowed: ["直接调整会员积分（由站主核准）", "审核二创、小说或贴吧", "修改站点设置或管理工作人员"],
  },
  novel_editor: {
    summary: "负责小说区的上架与审核",
    duties: ["审核、上架、退回、下架小说与章节", "置顶、精选、18+ 限制级标记", "编辑书籍信息、TXT 导入", "管理小说评论", "生成章节 AI 朗读"],
    not_allowed: ["设置“仅站长可见”与作者外链", "彻底删除小说", "管理二创、贴吧或会员"],
  },
  podcast_operator: {
    summary: "负责播客与听书",
    duties: ["审核、隐藏、恢复播客节目", "生成小说章节 AI 朗读"],
    not_allowed: ["处理贴吧、私信或弹幕", "修改朗读的站点设置与预算", "管理会员或工作人员"],
  },
};

/** 权限分组（权限责任表的分区） */
export const PERMISSION_GROUPS: Array<{ label: string; keys: string[] }> = [
  { label: "官方内容", keys: ["content.read_admin", "content.draft.write", "media.upload_official", "media.process", "content.submit", "content.review", "content.review_own", "content.publish", "content.suspend", "content.delete", "content.preview", "homepage.draft.write", "homepage.publish"] },
  { label: "社区与二创", keys: ["fanwork.moderate", "fanwork.review_pending", "community.post_official", "community.moderate", "submission.review", "polls.manage", "weekly.manage", "novel.manage", "podcast.moderate", "tts.generate", "user.mute", "user.suspend"] },
  { label: "会员", keys: ["user.read", "user.invite", "user.delete", "identity.official.manage"] },
  { label: "工作人员", keys: ["staff.invite", "staff.roles.manage", "staff.owner.manage"] },
  { label: "积分与交易", keys: ["points.policy.manage", "points.adjust.request", "points.adjust.approve", "orders.read", "refund.request", "refund.approve", "rewards.manage", "products.manage", "support.handle"] },
  { label: "站点设置", keys: ["settings.site", "settings.community", "settings.uploads", "settings.security", "settings.notifications", "settings.privacy", "settings.playback_security", "settings.integrations"] },
  { label: "上线、运维与审计", keys: ["release.verify", "release.activate", "operations.read", "operations.run", "audit.read", "data.export_sensitive"] },
];

export const MODE_LABELS: Record<GrantMode, string> = {
  all: "✓ 允许",
  scope: "范围",
  addon: "附加",
  request: "申请",
  readonly: "只读",
  own: "自己的",
  limited: "限额",
  summary: "摘要",
  special: "专门授权",
};

/** 必须全站范围的角色 */
export const GLOBAL_ONLY_ROLES: readonly RoleKey[] = ["owner", "superadmin", "intake_reviewer", "event_operator", "novel_editor", "podcast_operator"];

export type GrantMode = "all" | "scope" | "addon" | "request" | "readonly" | "own" | "limited" | "summary" | "special";

type Matrix = Partial<Record<RoleKey, GrantMode>>;

export const PERMISSIONS = {
  "fanwork.moderate": { label: "处理二创举报与下架", roles: { owner: "all", superadmin: "all", intake_reviewer: "all" } },
  "fanwork.review_pending": { label: "查看二创投稿并审核待审版本", roles: { intake_reviewer: "all" } },
  "content.read_admin": { label: "后台内容读取", roles: { owner: "all", superadmin: "all", content_editor: "scope", reviewer: "scope", community_moderator: "summary", support: "summary", auditor: "readonly" } },
  "content.draft.write": { label: "官方草稿编辑", roles: { owner: "all", superadmin: "all", content_editor: "scope" } },
  "media.upload_official": { label: "官方素材上传", roles: { owner: "all", superadmin: "all", content_editor: "scope" } },
  "content.submit": { label: "官方内容送审", roles: { owner: "all", superadmin: "all", content_editor: "scope" } },
  "content.review": { label: "官方版本审核", roles: { owner: "all", superadmin: "all", reviewer: "scope" } },
  // 默认禁止审核自己编辑或送审的版本；站主可对个别审核员专门授权（例如导演一人完成上架），审核会标记“单人运营”
  "content.review_own": { label: "审核自己参与的官方版本", roles: { superadmin: "special", reviewer: "special" } },
  "content.publish": { label: "发布、排程、替换上线版本", roles: { owner: "all", superadmin: "all", content_editor: "addon", reviewer: "addon" } },
  "content.suspend": { label: "官方内容下架", roles: { owner: "all", superadmin: "all", reviewer: "addon" } },
  "content.delete": { label: "彻底删除作品与集数", roles: { owner: "all", superadmin: "all" } },
  "content.preview": { label: "未发布版本预览", roles: { owner: "all", superadmin: "all", content_editor: "scope", reviewer: "scope" } },
  "homepage.draft.write": { label: "首页及公告草稿", roles: { owner: "all", superadmin: "all", content_editor: "scope" } },
  "homepage.publish": { label: "首页配置正式生效", roles: { owner: "all", superadmin: "all", reviewer: "addon" } },
  "submission.review": { label: "二创审核", roles: { owner: "all", superadmin: "all", reviewer: "scope", community_moderator: "addon" } },
  "community.post_official": { label: "发布官方动态（社区）", roles: { owner: "all", superadmin: "all", content_editor: "all", community_moderator: "addon" } },
  "community.moderate": { label: "隐藏评论、处理举报", roles: { owner: "all", superadmin: "all", content_editor: "addon", community_moderator: "all", auditor: "readonly" } },
  "user.mute": { label: "限时禁言普通用户", roles: { owner: "all", superadmin: "all", community_moderator: "limited" } },
  "user.suspend": { label: "停用普通用户账号", roles: { owner: "all", superadmin: "all", community_moderator: "request" } },
  "user.invite": { label: "邀请观众账号", roles: { owner: "all", superadmin: "all" } },
  "user.read": { label: "会员管理：查询会员资料与积分", roles: { owner: "all", superadmin: "all", community_moderator: "summary", support: "summary", auditor: "readonly" } },
  "user.delete": { label: "会员管理：注销（删除）会员", roles: { owner: "all", superadmin: "all" } },
  "staff.invite": { label: "邀请工作人员", roles: { owner: "all", superadmin: "limited" } },
  "staff.roles.manage": { label: "修改工作人员角色", roles: { owner: "all", superadmin: "limited", auditor: "readonly" } },
  "staff.owner.manage": { label: "站主授予及转交", roles: { owner: "all", auditor: "readonly" } },
  "identity.official.manage": { label: "官方徽章", roles: { owner: "all", superadmin: "addon", auditor: "readonly" } },
  "points.policy.manage": { label: "积分规则版本", roles: { owner: "all", superadmin: "addon", auditor: "readonly" } },
  "points.adjust.request": { label: "申请补分或冲正", roles: { owner: "all", superadmin: "all", support: "request" } },
  "points.adjust.approve": { label: "核准人工调整", roles: { owner: "all", superadmin: "addon", auditor: "readonly" } },
  "orders.read": { label: "查看订单", roles: { owner: "all", superadmin: "scope", support: "summary", auditor: "readonly" } },
  "refund.request": { label: "申请退款", roles: { owner: "all", superadmin: "all", support: "request" } },
  "refund.approve": { label: "审批退款", roles: { owner: "all", superadmin: "addon", auditor: "readonly" } },
  "settings.playback_security": { label: "播放保护设置", roles: { owner: "all", superadmin: "addon", auditor: "readonly" } },
  "settings.integrations": { label: "支付及服务配置", roles: { owner: "all", superadmin: "addon", auditor: "summary" } },
  "settings.site": { label: "站点公开资料", roles: { owner: "all", superadmin: "all" } },
  "settings.community": { label: "社区规则", roles: { owner: "all", superadmin: "all" } },
  "settings.uploads": { label: "文件类型与配额", roles: { owner: "all", superadmin: "addon" } },
  "settings.security": { label: "登录与安全策略", roles: { owner: "all", superadmin: "addon" } },
  "settings.notifications": { label: "通知模板与批量发布", roles: { owner: "all", superadmin: "all", content_editor: "scope" } },
  "settings.privacy": { label: "保存期、协议与隐私配置", roles: { owner: "all", superadmin: "addon", auditor: "summary" } },
  "release.verify": { label: "核验正式上线材料", roles: { owner: "all", superadmin: "addon", reviewer: "addon" } },
  "release.activate": { label: "正式开放", roles: { owner: "all" } },
  "operations.read": { label: "运维与配额", roles: { owner: "all", superadmin: "all", auditor: "readonly" } },
  "operations.run": { label: "重试、清理和恢复演练申请", roles: { owner: "all", superadmin: "addon" } },
  "rewards.manage": { label: "积分商城、票根盲盒、答题赏与活动", roles: { owner: "all", superadmin: "addon", event_operator: "all" } },
  "products.manage": { label: "会员商品配置", roles: { owner: "all", superadmin: "addon" } },
  "media.process": { label: "媒体处理操作员", roles: { owner: "all", superadmin: "addon", content_editor: "addon" } },
  "support.handle": { label: "客服工单处理", roles: { owner: "all", superadmin: "all", support: "scope" } },
  "polls.manage": { label: "投票活动：建立、设定、审核提名、作废票与结算", roles: { owner: "all", superadmin: "all", content_editor: "addon", community_moderator: "addon", event_operator: "all" } },
  "weekly.manage": { label: "每周必看：排期、候选审核与结算", roles: { owner: "all", superadmin: "all", event_operator: "all" } },
  "novel.manage": { label: "小说管理：编辑、审核、上下架与评论", roles: { owner: "all", superadmin: "all", novel_editor: "all" } },
  "podcast.moderate": { label: "播客审核与管理", roles: { owner: "all", superadmin: "all", community_moderator: "all", podcast_operator: "all" } },
  "tts.generate": { label: "生成小说章节 AI 朗读", roles: { owner: "all", superadmin: "addon", novel_editor: "all", podcast_operator: "all" } },
  "audit.read": { label: "操作审计", roles: { owner: "all", superadmin: "all", content_editor: "own", reviewer: "own", community_moderator: "own", support: "own", auditor: "all", event_operator: "own", novel_editor: "own", podcast_operator: "own" } },
  "data.export_sensitive": { label: "敏感业务数据导出", roles: { owner: "special", superadmin: "special", auditor: "special" } },
} as const satisfies Record<string, { label: string; roles: Matrix }>;

export type PermissionKey = keyof typeof PERMISSIONS;
export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as PermissionKey[];

/** 可通过 permission_grants 附加授予的权限（矩阵中出现 addon/special 的键） */
export function isGrantablePermission(key: string): key is PermissionKey {
  if (!(key in PERMISSIONS)) return false;
  const roles = PERMISSIONS[key as PermissionKey].roles as Matrix;
  return Object.values(roles).some((m) => m === "addon" || m === "special");
}

export function roleMode(role: RoleKey, perm: PermissionKey): GrantMode | undefined {
  return (PERMISSIONS[perm].roles as Matrix)[role];
}
