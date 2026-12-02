/** 官方群分类：新作品提醒按分类推到对应的群（站主 2026-11-30） */
export const FEED_TOPICS = {
  all: "综合（所有新作品都推）",
  episode: "正片",
  fanwork: "二创",
  podcast: "播客",
  card: "票卡",
  novel: "小说",
  post: "贴吧",
  chat: "闲话家常（不推送）",
} as const;
export type FeedTopic = keyof typeof FEED_TOPICS;
export const FEED_TOPIC_KEYS = Object.keys(FEED_TOPICS) as [FeedTopic, ...FeedTopic[]];
