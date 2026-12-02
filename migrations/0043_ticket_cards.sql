-- 0043 票根盲盒（站主 2026-11-26 要求）
--   积分买卡包（默认 5 张 50 积分），抽出限量编号票根；五级稀有度 N / R / SR / SSR / UR，每款发行量固定，发完即不再出现。
--   保底：每包第 5 张至少 R；连续 N 包（默认 10）未出 SSR 以上，下一包第 5 张保底 SSR 以上。
--   重复卡：可保留、分解回积分（编号作废，不回卡池）、转赠给其他会员。
--   原子性：扣分流水、卡包、编号发放在同一批次；发行量由触发器把关，余额不足由 batch_guard 中止。

CREATE TABLE card_series (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  subtitle     TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','on_sale','off_sale')),
  pack_cost    INTEGER NOT NULL CHECK (pack_cost BETWEEN 1 AND 100000),
  pack_size    INTEGER NOT NULL DEFAULT 5 CHECK (pack_size BETWEEN 1 AND 10),
  pity_every   INTEGER NOT NULL DEFAULT 10 CHECK (pity_every BETWEEN 1 AND 100),
  version      INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE cards (
  id               TEXT PRIMARY KEY,                 -- s1-n01
  series_id        TEXT NOT NULL REFERENCES card_series(id),
  code             TEXT NOT NULL,                    -- n01
  rarity           TEXT NOT NULL CHECK (rarity IN ('N','R','SR','SSR','UR')),
  title            TEXT NOT NULL,
  episode_label    TEXT NOT NULL DEFAULT '',
  quote            TEXT,
  story            TEXT NOT NULL DEFAULT '',
  supply           INTEGER NOT NULL CHECK (supply BETWEEN 1 AND 1000000),
  issued_count     INTEGER NOT NULL DEFAULT 0 CHECK (issued_count >= 0),
  dismantled_count INTEGER NOT NULL DEFAULT 0 CHECK (dismantled_count >= 0),
  art_key          TEXT NOT NULL,
  teaser_key       TEXT NOT NULL,
  sort_order       INTEGER NOT NULL DEFAULT 0,
  UNIQUE (series_id, code)
);
CREATE INDEX cards_series ON cards(series_id, sort_order);
-- 发行量：超发即中止整个开包批次
CREATE TRIGGER cards_supply_guard BEFORE UPDATE OF issued_count ON cards
  WHEN NEW.issued_count > NEW.supply AND NEW.issued_count > OLD.issued_count
  BEGIN SELECT RAISE(ABORT, 'OUT_OF_STOCK'); END;

CREATE TABLE card_packs (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  series_id        TEXT NOT NULL REFERENCES card_series(id),
  cost             INTEGER NOT NULL CHECK (cost > 0),
  ledger_id        TEXT NOT NULL REFERENCES points_ledger(id),
  idempotency_key  TEXT NOT NULL,
  has_ssr          INTEGER NOT NULL DEFAULT 0,       -- 本包含 SSR 以上（保底计数用）
  pity_used        INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX card_packs_user ON card_packs(user_id, series_id, created_at);
CREATE TRIGGER card_packs_no_delete BEFORE DELETE ON card_packs BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

CREATE TABLE card_copies (
  id             TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL REFERENCES cards(id),
  serial         INTEGER NOT NULL CHECK (serial >= 1),
  owner_id       TEXT NOT NULL REFERENCES users(id),
  status         TEXT NOT NULL DEFAULT 'owned' CHECK (status IN ('owned','dismantled')),
  pack_id        TEXT REFERENCES card_packs(id),
  slot           INTEGER,
  obtained_via   TEXT NOT NULL DEFAULT 'pack' CHECK (obtained_via IN ('pack','transfer','staff')),
  obtained_at    INTEGER NOT NULL,
  dismantled_at  INTEGER,
  dismantle_ledger_id TEXT REFERENCES points_ledger(id),
  created_at     INTEGER NOT NULL,
  UNIQUE (card_id, serial)
);
CREATE INDEX card_copies_owner ON card_copies(owner_id, status, card_id);
CREATE INDEX card_copies_pack ON card_copies(pack_id, slot);
-- 编号不能超过发行量
CREATE TRIGGER card_copies_serial_guard BEFORE INSERT ON card_copies
  WHEN NEW.serial > (SELECT supply FROM cards WHERE id = NEW.card_id)
  BEGIN SELECT RAISE(ABORT, 'OUT_OF_STOCK'); END;
-- 分解不可逆
CREATE TRIGGER card_copies_status_flow BEFORE UPDATE OF status ON card_copies
  WHEN OLD.status = 'dismantled' AND NEW.status != 'dismantled'
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;
CREATE TRIGGER card_copies_no_delete BEFORE DELETE ON card_copies BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

CREATE TABLE card_transfers (
  id          TEXT PRIMARY KEY,
  copy_id     TEXT NOT NULL REFERENCES card_copies(id),
  from_user   TEXT NOT NULL REFERENCES users(id),
  to_user     TEXT NOT NULL REFERENCES users(id),
  message     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
CREATE INDEX card_transfers_from ON card_transfers(from_user, created_at);
CREATE INDEX card_transfers_to ON card_transfers(to_user, created_at);
CREATE INDEX card_transfers_copy ON card_transfers(copy_id, created_at);
CREATE TRIGGER card_transfers_no_update BEFORE UPDATE ON card_transfers BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER card_transfers_no_delete BEFORE DELETE ON card_transfers BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;


-- ── 第一弹：40 款（N 17 / R 10 / SR 7 / SSR 4 / UR 2），默认未开售，后台开售 ──
INSERT INTO card_series (id, title, subtitle, status, pack_cost, pack_size, pity_every, created_at, updated_at) VALUES ('s1', 'WKKW 第一弹', '从寝室到中央大街', 'draft', 50, 5, 10, 1795660000000, 1795660000000);
INSERT INTO cards (id, series_id, code, rarity, title, episode_label, quote, story, supply, art_key, teaser_key, sort_order) VALUES
  ('s1-n01', 's1', 'n01', 'N', '三句话踩雷', '第1集', '我发那话纯纯脑瓜子抽筋', '半夜躺在床上随手发了三句话，句句踩在雷上。对面迟迟没回，赵凯盯着屏幕越想越慌：这傻大个，明天不会真要揍我吧？', 500, 'cards/s1/n01.679b0686e9.webp', 'cards/s1/n01.t.webp', 1),
  ('s1-n02', 's1', 'n02', 'N', '球场对峙', '第2集', '你还跟我记仇呢', '误会在篮球场上炸开。23 号逼近一步，1 号嘴上不认输，心里已经在想往哪跑——结果先说出口的，是一句“我请你吃饭吧”。', 500, 'cards/s1/n02.361c376884.webp', 'cards/s1/n02.t.webp', 2),
  ('s1-n03', 's1', 'n03', 'N', '都是你爱吃的', '第3集', '都是你爱吃的', '校外小饭馆，一桌经典地三鲜。有人不声不响往他碗里夹菜，熟练得像练过。赵凯举着筷子愣住：这是兄弟照顾，还是……', 500, 'cards/s1/n03.d2fc1e469a.webp', 'cards/s1/n03.t.webp', 3),
  ('s1-n04', 's1', 'n04', 'N', '他是不是在偷瞄我', '第4集', '他是不是搁那偷瞄我呢', '做实验、测数据，连上课都心不在焉。越来越多的细节堆在一起，赵凯得出一个惊天结论：我兄弟，好像看上我了。', 500, 'cards/s1/n04.5aeb50a7ca.webp', 'cards/s1/n04.t.webp', 4),
  ('s1-n05', 's1', 'n05', 'N', '真假兄弟情', '第5集', '好好好我关门', '嘴上天天喊兄弟，行动却处处不对劲。寝室门一关，赵凯抓着头发想不通：王武，你这兄弟情到底是真是假？', 500, 'cards/s1/n05.c105e46a99.webp', 'cards/s1/n05.t.webp', 5),
  ('s1-n06', 's1', 'n06', 'N', '正面回答我', '第6集', '你别装哑巴你说话', '夜市烧烤摊，一瓶汽水壮胆。赵凯不想再猜来猜去了：王武，是个爷们就正面回答我！', 500, 'cards/s1/n06.1e9ae805c2.webp', 'cards/s1/n06.t.webp', 6),
  ('s1-n07', 's1', 'n07', 'N', '多年前的信', '第7集', '我折了好几天', '一封压在箱底多年的信，一捧亲手折的幸运星。原来那些看似偶然的靠近，早在很久以前就悄悄开始了。', 500, 'cards/s1/n07.0ee87e6c86.webp', 'cards/s1/n07.t.webp', 7),
  ('s1-n08', 's1', 'n08', 'N', '连环计', '第8集', '我可是纯爷们', '赵凯精心布下连环计，又是介绍对象、又是旁敲侧击。计划一环扣一环，最后吃闭门羹的，还是王武。', 500, 'cards/s1/n08.7686c7cd18.webp', 'cards/s1/n08.t.webp', 8),
  ('s1-n09', 's1', 'n09', 'N', '甜甜的恋爱', '第9集', '这甜甜的恋爱可算轮到我赵凯了', '雪地里捧着手机傻笑了三天，网恋的甜头刚冒出来，寝室兄弟全围上来看热闹。有人站在后面，什么也没说。', 500, 'cards/s1/n09.f861a2b931.webp', 'cards/s1/n09.t.webp', 9),
  ('s1-n10', 's1', 'n10', 'N', '见不得你垂头丧气', '第10集', '不会让你做你不喜欢的事', '健身房角落的长凳，两个人并肩坐着。兄弟垂头丧气，赵凯嘴上不饶人，却一直陪在身边，把他从低谷里往外拉。', 500, 'cards/s1/n10.09622d0bb8.webp', 'cards/s1/n10.t.webp', 10),
  ('s1-n11', 's1', 'n11', 'N', '哪里不对', '第11集', '那是你平时有氧太少了', '明明只是普通的兄弟相处，可一想到武哥，心里就莫名发紧。赵凯开始察觉：自己好像，有哪里不对劲。', 500, 'cards/s1/n11.73c70e5563.webp', 'cards/s1/n11.t.webp', 11),
  ('s1-n12', 's1', 'n12', 'N', '你多笑一笑', '第12集', '别整天跟个小苦瓜似的', '那个总板着脸的大个子终于笑了。“武哥，你多笑一笑，很好看。”一句话，让他当场愣住。', 500, 'cards/s1/n12.3c6fa03e95.webp', 'cards/s1/n12.t.webp', 12),
  ('s1-n13', 's1', 'n13', 'N', '我特别高兴', '第13集', '这是个好事啊', '脸色明明不对，嘴上却说“我特别高兴”。武哥的反常被赵凯一眼看穿，那些没说出口的心事，也快藏不住了。', 500, 'cards/s1/n13.a97599f102.webp', 'cards/s1/n13.t.webp', 13),
  ('s1-n14', 's1', 'n14', 'N', '陪你熬过去', '第14集', '他没那么坏', '听说好兄弟被人甩了，赵凯又气又心疼。冬夜的台阶上，他什么大道理也没讲，就这样陪着坐了很久。', 500, 'cards/s1/n14.782fc7dbd6.webp', 'cards/s1/n14.t.webp', 14),
  ('s1-n15', 's1', 'n15', 'N', '原来你会唱歌', '第15集', '武哥想不到你唱的还挺好的', '看完电影，走在雪夜的路灯下，意外听见武哥唱歌。一段旋律，让两个人之间的空气悄悄变得不一样。', 500, 'cards/s1/n15.79a411d370.webp', 'cards/s1/n15.t.webp', 15),
  ('s1-n16', 's1', 'n16', 'N', '我和我妈', '第16集', '这是我和我妈的故事', '相框里的旧照片，花店里的每一束花。那些藏在日常里的爱与遗憾，让他们对彼此、对家人，都多懂了一点。', 500, 'cards/s1/n16.0ec4fdecb3.webp', 'cards/s1/n16.t.webp', 16),
  ('s1-n17', 's1', 'n17', 'N', '一年前的新室友', '第17集', '还差一个人吧，谁啊', '一年前的开学日，寝室门口来了个一米九的大块头，扛着行李，一句话都没有。谁也没想到，故事从这里开始。', 500, 'cards/s1/n17.631d0ba226.webp', 'cards/s1/n17.t.webp', 17),
  ('s1-r01', 's1', 'r01', 'R', '抢第一', '第17集', '这傻大哥又跟我抢是吧', '军训扛沙袋冲刺，赵凯咬着牙要拿第一，旁边的大个子偏偏不紧不慢地跟着。这一局，他总觉得是对方让着自己。', 200, 'cards/s1/r01.0f55d994a7.webp', 'cards/s1/r01.t.webp', 18),
  ('s1-r02', 's1', 'r02', 'R', '你这兄弟我认了', '第17集', '学这玩意也不是拿来欺负人的', '操场上的一次握手，较劲变成了佩服。“你这兄弟，我认了！”东北寝室的交情，从这一握开始算数。', 200, 'cards/s1/r02.6cf23771d3.webp', 'cards/s1/r02.t.webp', 19),
  ('s1-r03', 's1', 'r03', 'R', '让你不舒服了吗', '第7集', '所以我还是让你不舒服了吗', '烧烤摊的灯光下，赵凯揪着衣领要个说法。被揪住的人低着头，问出口的却是一句小心翼翼的话。', 200, 'cards/s1/r03.e28d216145.webp', 'cards/s1/r03.t.webp', 20),
  ('s1-r04', 's1', 'r04', 'R', '就安慰一下吧', '第9集', '就安慰一下吧', '一个结结实实的熊抱，把所有委屈都圈进怀里。动作笨拙，力气很大，嘴上只说：就安慰一下吧。', 200, 'cards/s1/r04.c49e0e626d.webp', 'cards/s1/r04.t.webp', 21),
  ('s1-r05', 's1', 'r05', 'R', '生日蛋糕', '第12集', '我可没见过武哥笑这么开心啊', '寝室兄弟凑钱订了蛋糕，包间里烛光一亮，那个总板着脸的人，笑得像个孩子。', 200, 'cards/s1/r05.8c39b78806.webp', 'cards/s1/r05.t.webp', 22),
  ('s1-r06', 's1', 'r06', 'R', '护食郎', '第3集', '他都直呲牙', '据可靠消息：超子想抢他一块锅包肉，他当场直呲牙。可他夹给赵凯的，全是溜肉段。', 200, 'cards/s1/r06.d59d5a9f44.webp', 'cards/s1/r06.t.webp', 23),
  ('s1-r07', 's1', 'r07', 'R', '你确实牛', '第17集', '你确实牛', '军训后的水房，一个刷牙一个擦脸，肩膀都晒脱了皮。较劲了一整天，最后憋出一句：你确实牛。', 200, 'cards/s1/r07.3d84f7df4d.webp', 'cards/s1/r07.t.webp', 24),
  ('s1-r08', 's1', 'r08', 'R', '泳池合照', '番外·夏日', NULL, '冬天在哈尔滨冻得直哈白气，夏天就得在泳池边晒成同一个色号。合照的时候，有人悄悄往旁边靠了半步。', 200, 'cards/s1/r08.c2bf95fae5.webp', 'cards/s1/r08.t.webp', 25),
  ('s1-r09', 's1', 'r09', 'R', '日落池边', '番外·夏日', NULL, '玩累了就并排坐在池边，脚泡在水里，看太阳一点点落下去。谁都没说话，也不觉得尴尬。', 200, 'cards/s1/r09.65b0b018a8.webp', 'cards/s1/r09.t.webp', 26),
  ('s1-r10', 's1', 'r10', 'R', '网球场的王武', '番外·网球', NULL, '屈膝、侧步、挥拍——这个一米九的大块头，在球场上意外地灵活。场边有人看得忘了喊加油。', 200, 'cards/s1/r10.ac523234ff.webp', 'cards/s1/r10.t.webp', 27),
  ('s1-sr01', 's1', 'sr01', 'SR', '给我使全劲儿', '第17集·下', '王武！给我使全劲儿！', '扛着沙袋冲过跑道，赵凯一边喘一边吼。他要的不是赢，是一场谁也不让谁的真比赛。', 80, 'cards/s1/sr01.957515fd00.webp', 'cards/s1/sr01.t.webp', 28),
  ('s1-sr02', 's1', 'sr02', 'SR', '有事冲我来', '第17集·下', '我是三班班长！有事冲我来！', '有人笑王武是闷葫芦，推两下都不敢吭声。赵凯一步挡在前面——这个大个子，我罩了。', 80, 'cards/s1/sr02.a8669cea55.webp', 'cards/s1/sr02.t.webp', 29),
  ('s1-sr03', 's1', 'sr03', 'SR', '班长罩你', '第17集·下', '以后在学校，班长罩你！', '夕阳下的看台，两瓶矿泉水碰在一起。一个笑得张扬，一个笑得腼腆。', 80, 'cards/s1/sr03.a26d420627.webp', 'cards/s1/sr03.t.webp', 30),
  ('s1-sr04', 's1', 'sr04', 'SR', '被人护着', '第17集·下', '原来……被人护着，是这种感觉。', '熄灯后的寝室，王武望着天花板，嘴角压都压不住。从小到大，他第一次被人护在身后。', 80, 'cards/s1/sr04.b868be3ec7.webp', 'cards/s1/sr04.t.webp', 31),
  ('s1-sr05', 's1', 'sr05', 'SR', '那你倒是松手啊', '第18集', '那你倒是松手啊。', '中央大街落着雪，粉色礼盒在两双手之间僵持。递的人不肯松手，接的人也不敢用力。', 80, 'cards/s1/sr05.0dc4027faf.webp', 'cards/s1/sr05.t.webp', 32),
  ('s1-sr06', 's1', 'sr06', 'SR', '媳妇，你的糖葫芦', '番外·糖葫芦', '媳妇，你的糖葫芦！', '哈尔滨冬天的街边，偏偏撞见周超和李征。王武举着两串糖葫芦大步走来，一嗓子喊出去，全场安静。', 80, 'cards/s1/sr06.3eb8cedf11.webp', 'cards/s1/sr06.t.webp', 33),
  ('s1-sr07', 's1', 'sr07', 'SR', '媳——妇？', '番外·糖葫芦', '媳——妇？', '赵凯从脸红到耳根，头顶直冒热气，低头接过糖葫芦。旁边两个人捂着嘴，笑得肩膀直抖。', 80, 'cards/s1/sr07.1c73f171c0.webp', 'cards/s1/sr07.t.webp', 34),
  ('s1-ssr01', 's1', 'ssr01', 'SSR', '捧花的人', '第18集', '以后我不提这事了', '雪夜的中央大街，他抱着一捧粉玫瑰站在路灯下。说好不提了，可那束花，一直没舍得放下。', 20, 'cards/s1/ssr01.ec25dd5a5d.webp', 'cards/s1/ssr01.t.webp', 35),
  ('s1-ssr02', 's1', 'ssr02', 'SSR', '嘴硬脸红', '第18集', '就知道你是装的', '嘴上一句不认，耳朵先红透了。东北爷们赵凯，这辈子都学不会把心事藏好。', 20, 'cards/s1/ssr02.aa4da7eca0.webp', 'cards/s1/ssr02.t.webp', 36),
  ('s1-ssr03', 's1', 'ssr03', 'SSR', '水房谈心', '第17集', '你在前头指挥，后头有我呢', '深夜的水房，水龙头滴答作响。他说得很慢，但每一个字都算数。', 20, 'cards/s1/ssr03.0bab3bb65e.webp', 'cards/s1/ssr03.t.webp', 37),
  ('s1-ssr04', 's1', 'ssr04', 'SSR', '雪街送玫瑰', '第18集', '你这啥意思？', '好不容易把人喊回来，盒子也递到手里了。他瞅瞅那朵粉玫瑰，又瞅瞅我——武哥，你平时话也没这么多啊！', 20, 'cards/s1/ssr04.ba02977f15.webp', 'cards/s1/ssr04.t.webp', 38),
  ('s1-ur01', 's1', 'ur01', 'UR', 'Forever', '第18集', '王武，你他妈敢亲我？！', '粉色礼盒上烫着一行英文花语：Forever。那天的雪下得很轻，有人的心跳声却很响。', 3, 'cards/s1/ur01.3586541156.webp', 'cards/s1/ur01.t.webp', 39),
  ('s1-ur02', 's1', 'ur02', 'UR', '一年前，门口', '第17集', '我赵凯从小到大靠的都是实力', '一年前，新寝室来了个一米九的大块头。那时谁也不知道，这一眼，会看上整整一年，还有以后。', 3, 'cards/s1/ur02.aa5957bbda.webp', 'cards/s1/ur02.t.webp', 40);
