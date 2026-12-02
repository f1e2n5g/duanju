-- 0053 第三弹 s3「WKKW 第三弹」（第19集）：32 款（N2 R16 SR4 SSR4 UR6），限量 500/200/80/20/3。
--   预告：status = on_sale 但 sale_starts_at 未到 → 会员看得到、买不了；2026-11-29 21:00（北京时间）自动开卖。
--   组合包：bundle_reward_id 不为空的弹，卡包只能和一套表情一起买（价格 = pack_cost）。
--     第一次必须搭配 bundle_reward_id 那套（第十九弹表情）；之后每次可任选一套还没兑换过的表情。
--   rewards.bundle_series_id：这套表情不单独卖，只在该弹组合包里出现。
ALTER TABLE card_series ADD COLUMN sale_starts_at INTEGER;
ALTER TABLE card_series ADD COLUMN bundle_reward_id TEXT;
ALTER TABLE rewards ADD COLUMN bundle_series_id TEXT;
ALTER TABLE card_packs ADD COLUMN redemption_id TEXT;
INSERT OR IGNORE INTO card_series (id, title, subtitle, status, pack_cost, pack_size, pity_every, sale_starts_at, bundle_reward_id, created_at, updated_at)
  VALUES ('s3', 'WKKW 第三弹', '想送我礼物？那就送…', 'on_sale', 100, 5, 10, 1795957200000, 'rw_arh5wm9yengfynivnb2h47zqwj', 1795760000000, 1795760000000);
UPDATE rewards SET bundle_series_id = 's3', updated_at = 1795760000000 WHERE id = 'rw_arh5wm9yengfynivnb2h47zqwj';
INSERT OR IGNORE INTO cards (id, series_id, code, rarity, title, episode_label, quote, story, supply, art_key, teaser_key, sort_order) VALUES
  ('s3-n01', 's3', 'n01', 'N', '中央大街', '第19集', '中央大街', '雪后的中央大街，街角的欧式老建筑。', 500, 'cards/s3/n01.2b3ac1e1aa.webp', 'cards/s3/n01.t.webp', 1),
  ('s3-n02', 's3', 'n02', 'N', '友情出演', '第19集', '友情出演：优雅美生活', '赵凯大口啃着马迭尔，身后是友情出演的客串嘉宾。', 500, 'cards/s3/n02.b3564a95fc.webp', 'cards/s3/n02.t.webp', 2),
  ('s3-r01', 's3', 'r01', 'R', '带沟里了', '第19集', '哎，我算是被你带沟里了。', '雪后的中央大街，两人拎着纸袋并肩走，王武还是不放心。', 200, 'cards/s3/r01.9175d41be8.webp', 'cards/s3/r01.t.webp', 3),
  ('s3-r02', 's3', 'r02', 'R', '那咱俩…', '第19集', '那咱俩…', '王武侧过头看着赵凯，话说到一半又咽了回去。', 200, 'cards/s3/r02.722ba59411.webp', 'cards/s3/r02.t.webp', 4),
  ('s3-r03', 's3', 'r03', 'R', '我既然处了', '第19集', '我知道你想啥呢，放心。我既然处了，就肯定当个事。', '不用他问完，赵凯就先给了答案。', 200, 'cards/s3/r03.6d75c93a11.webp', 'cards/s3/r03.t.webp', 5),
  ('s3-r04', 's3', 'r04', 'R', '傻不拉几的', '第19集', '行了行了，你别笑的傻不拉几的。咱俩也不可能处一辈子。', '赵凯嫌他笑得傻，顺手把丑话说在了前头。', 200, 'cards/s3/r04.a609fca2ba.webp', 'cards/s3/r04.t.webp', 6),
  ('s3-r05', 's3', 'r05', 'R', '各走各的路', '第19集', '反正，各自走各自的路。', '雪街上两个背影，嘴上说着散，脚步却挨得很近。', 200, 'cards/s3/r05.fb25e03503.webp', 'cards/s3/r05.t.webp', 7),
  ('s3-r06', 's3', 'r06', 'R', '嗯，我知道', '第19集', '嗯，我知道。有几个处一辈子的呀。', '王武平静地接话，看不出心里在想什么。', 200, 'cards/s3/r06.61408e6b41.webp', 'cards/s3/r06.t.webp', 8),
  ('s3-r07', 's3', 'r07', 'R', '你心里有数就行', '第19集', '行，你心里有数就行。', '赵凯侧眼瞄了瞄武哥，确认他听进去了。', 200, 'cards/s3/r07.4ea30aa1ca.webp', 'cards/s3/r07.t.webp', 9),
  ('s3-r08', 's3', 'r08', 'R', '瞅给你美的', '第19集', '这家伙瞅给你美的，那么开心，不耷拉脑袋了。', '赵凯搭着武哥的肩边走边逗，王武一路傻笑。', 200, 'cards/s3/r08.efc6d0d7f9.webp', 'cards/s3/r08.t.webp', 10),
  ('s3-r09', 's3', 'r09', 'R', '你俩可算回来了', '第19集', '我去了老铁，你俩可算回来了，买冰棍买这老半天。', '回到文创店，室友们早就等急了。', 200, 'cards/s3/r09.84b0ec3f97.webp', 'cards/s3/r09.t.webp', 11),
  ('s3-r10', 's3', 'r10', 'R', '镇定镇定', '第19集', '赵凯，镇定镇定，别让这俩小玩意看出啥来。', '头上绑着「镇定」发带，赵凯暗暗提醒自己千万别露馅。', 200, 'cards/s3/r10.31844997cc.webp', 'cards/s3/r10.t.webp', 12),
  ('s3-r11', 's3', 'r11', 'R', '马迭尔多难买', '第19集', '排队呗，马迭尔多难买啊。', '赵凯装作若无其事，借口张口就来。', 200, 'cards/s3/r11.4199763534.webp', 'cards/s3/r11.t.webp', 13),
  ('s3-r12', 's3', 'r12', 'R', '凯哥脸咋红了', '第19集', '哎？凯哥脸咋红成这样？', '周超一眼就看出了不对劲。', 200, 'cards/s3/r12.a664abc629.webp', 'cards/s3/r12.t.webp', 14),
  ('s3-r13', 's3', 'r13', 'R', '吃吧一人一根', '第19集', '吃吧，一人一根。', '武哥从纸袋里掏出马迭尔，给每个人都分了一根。', 200, 'cards/s3/r13.5e48950c83.webp', 'cards/s3/r13.t.webp', 15),
  ('s3-r14', 's3', 'r14', 'R', '买啥买', '第19集', '买啥买，看看得了。', '叼着冰棍棍，赵凯皱着脸推辞。', 200, 'cards/s3/r14.436c4fbf80.webp', 'cards/s3/r14.t.webp', 16),
  ('s3-r15', 's3', 'r15', 'R', '给你个回礼呗', '第19集', '给你个回礼呗，你都送我东西了。', '上回赵凯送了花，这回轮到武哥回礼。', 200, 'cards/s3/r15.32865e8e88.webp', 'cards/s3/r15.t.webp', 17),
  ('s3-r16', 's3', 'r16', 'R', '还回上礼了', '第19集', '还回上礼了。哎，你要是想回礼…', '赵凯挑了挑眉，话锋一转。', 200, 'cards/s3/r16.4a06672eca.webp', 'cards/s3/r16.t.webp', 18),
  ('s3-sr01', 's3', 'sr01', 'SR', '赵凯你真好', '第19集', '不管你是真心的，还是为了哄我高兴，有你这句话，我就踏实了。', '王武笑得两颊发红，心里那块石头终于落了地。', 80, 'cards/s3/sr01.1d077a7ec5.webp', 'cards/s3/sr01.t.webp', 19),
  ('s3-sr02', 's3', 'sr02', 'SR', '我没红吧', '第19集', '我脸红了吗？我没红吧？肯定是冻的，天太冷了。', '头顶冒出一圈问号，赵凯拼命给自己的脸红找理由。', 80, 'cards/s3/sr02.ff764b7a52.webp', 'cards/s3/sr02.t.webp', 20),
  ('s3-sr03', 's3', 'sr03', 'SR', '哎武哥看这个', '第19集', '哎武哥看这个。', '赵凯随手一指，武哥马上就要掏钱。', 80, 'cards/s3/sr03.b57836f40b.webp', 'cards/s3/sr03.t.webp', 21),
  ('s3-sr04', 's3', 'sr04', 'SR', '你就送我…', '第19集', '你就送我…', '想送我礼物？那就送……后半句，被赵凯藏进了悄悄话里。', 80, 'cards/s3/sr04.dc98519b34.webp', 'cards/s3/sr04.t.webp', 22),
  ('s3-ssr01', 's3', 'ssr01', 'SSR', '这事没得商量', '第19集', '这事没得商量，往后我宁可柏拉图。', '跟这么个大块头处对象，往后总不能是我……赵凯在心里给自己定下第一条规矩。', 20, 'cards/s3/ssr01.63ae83a48c.webp', 'cards/s3/ssr01.t.webp', 23),
  ('s3-ssr02', 's3', 'ssr02', 'SSR', '我一定好好对你', '第19集', '谢谢你，赵凯。我一定好好对你。', '没想到赵凯为他想了这么多，武哥笑得合不拢嘴。', 20, 'cards/s3/ssr02.ae50b9d368.webp', 'cards/s3/ssr02.t.webp', 24),
  ('s3-ssr03', 's3', 'ssr03', 'SSR', '心里贼开心', '第19集', '但凡武哥一笑，我就觉着心里贼开心。好像打开学那会就这样了。', '走着走着，赵凯忽然发现，自己早就栽了，只是一直没意识到。', 20, 'cards/s3/ssr03.f682ae3cd5.webp', 'cards/s3/ssr03.t.webp', 25),
  ('s3-ssr04', 's3', 'ssr04', 'SSR', '到时候我给你买', '第19集', '行，到时候我给你买。', '武哥一口答应，赵凯抱着胳膊得意地笑。To Be Continued。', 20, 'cards/s3/ssr04.b2538db5de.webp', 'cards/s3/ssr04.t.webp', 26),
  ('s3-ur01', 's3', 'ur01', 'UR', '我精神焕发', '第19集', '我、我精神焕发。', '室友一句「凯哥脸咋红成这样」，赵凯当场慌了，借口一个接一个。', 3, 'cards/s3/ur01.a7460e84b0.webp', 'cards/s3/ur01.t.webp', 27),
  ('s3-ur02', 's3', 'ur02', 'UR', '你就送我…', '第19集', '哎，你要是想回礼……你就送我…', '纪念品店里，赵凯凑到武哥耳边，用手挡着说了句悄悄话。说的是什么，只有王武知道。', 3, 'cards/s3/ur02.3942dfb3a5.webp', 'cards/s3/ur02.t.webp', 28),
  ('s3-ur03', 's3', 'ur03', 'UR', '哎武哥看这个', '第19集', '哎武哥看这个。', '叼着马迭尔的冰棍棍，赵凯搭着武哥的肩，在钥匙扣墙前挑中了一个小挂件。', 3, 'cards/s3/ur03.73565b2f53.webp', 'cards/s3/ur03.t.webp', 29),
  ('s3-ur04', 's3', 'ur04', 'UR', '我既然处了', '第19集', '我既然处了，就肯定当个事。', '雪天的中央大街，赵凯低着头不看他，话却说得斩钉截铁。', 3, 'cards/s3/ur04.a35f0e3b60.webp', 'cards/s3/ur04.t.webp', 30),
  ('s3-ur05', 's3', 'ur05', 'UR', '赵凯你真好', '第19集', '赵凯你真好。有你这句话，我、我就踏实了。', '「不可能半道把你甩了。」一句话，让王武笑红了脸。', 3, 'cards/s3/ur05.3ac882d9c0.webp', 'cards/s3/ur05.t.webp', 31),
  ('s3-ur06', 's3', 'ur06', 'UR', '悄悄话', '第19集', '你就送我…', '货架前，两个人靠得很近。武哥斜着眼听完，嘴角已经压不住了。', 3, 'cards/s3/ur06.89fe26c7bd.webp', 'cards/s3/ur06.t.webp', 32);
