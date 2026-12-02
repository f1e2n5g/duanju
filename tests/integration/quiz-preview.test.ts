import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";
import { QUIZ_EVENT } from "../../src/shared/quiz-event";

// 第二届看图选答案：站主预览期间只有站主看得到、玩得到；其他人看到的是第一届
let owner: Client;
let m: Client;

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerpv");
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "qz-preview-000001" });
  m = new Client();
  await m.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "pvfan", password: PASSWORD, display_name: "测试pvfan" });
  const opts = ["A", "B", "C", "D"].map((L) => ({ id: L, text: `选项${L}`, img: `Q001_${L}`, px: 50, py: 50, fit: "cover" }));
  for (let n = 1; n <= QUIZ_EVENT.questionCount; n++) {
    await db().prepare(`INSERT INTO quiz_questions (id, event_id, batch, no, kind, time_limit_sec, scope_label, stem, options_json, answer_option_id, explanation, excl_group) VALUES (?1, ?2, 1, ?3, 'single', 20, '第1集', '题目', ?4, 'A', '', NULL)`)
      .bind(`pqt${n}`, QUIZ_EVENT.id, n, JSON.stringify(opts)).run();
  }
  await (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET.put("quiz/pic2612/f/Q001_A.jpg", "jpg");
});

it("会员看不到预览中的新一届，也拿不到题图", async () => {
  expect(QUIZ_EVENT.ownerOnly).toBe(true);
  const st = (await m.get("/api/v1/quiz")).json.data;
  expect(st.event.id).not.toBe(QUIZ_EVENT.id);
  expect(st.event.phase).toBe("ended");
  expect(st.event.preview).toBe(false);
  expect((await m.post("/api/v1/quiz/attempts", {})).status).toBe(409);
  expect((await m.get("/api/v1/quiz/img/pqt1/A")).status).toBe(404);
  expect((await new Client().get("/api/v1/quiz/img/pqt1/A")).status).toBe(404);
});

it("站主不受开始时间限制，可以开局；题目给图片网址、不给答案", async () => {
  const st = (await owner.get("/api/v1/quiz")).json.data;
  expect(st.event.id).toBe(QUIZ_EVENT.id);
  expect(st.event.preview).toBe(true);
  expect(st.event.phase).toBe("live");
  const r = await owner.post("/api/v1/quiz/attempts", {});
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const q = r.json.data.question;
  expect(q.options).toHaveLength(4);
  expect(q.options[0].img_url).toMatch(/^\/api\/v1\/quiz\/img\/pqt\d+\/[A-D]$/);
  expect(JSON.stringify(q)).not.toMatch(/answer/);
  const img = await owner.get("/api/v1/quiz/img/pqt1/A");
  expect(img.status).toBe(200);
});
