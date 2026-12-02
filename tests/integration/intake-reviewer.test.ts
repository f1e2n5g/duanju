import { expect, it } from "vitest";
import { inviteStaff, makeOwner, startClock } from "./helpers";

it("投稿审核员只可进入待审二创队列", async () => {
  startClock();
  const owner = await makeOwner("intakeowner");
  const reviewer = await inviteStaff(owner, { role_key: "intake_reviewer", scope_mode: "all" }, "intakestaff");
  const base = "/api/v1/admin";
  expect((await reviewer.get(base + "/submissions")).status).toBe(200);
  for (const status of ["submitted", "approved", "changes_requested", "rejected", "draft", "all"]) {
    expect((await reviewer.get(base + "/submissions?status=" + status)).status).toBe(200);
  }
  for (const path of [ "/community/posts", "/reports", "/novels", "/settings", "/fanworks/kpi"]) {
    expect((await reviewer.get(base + path)).status).toBe(403);
  }
  for (const path of ["/community/posts/test/moderation", "/reports/test/resolve", "/fanworks/test/purge", "/users/test/mute"]) {
    expect((await reviewer.post(base + path, {})).status).toBe(403);
  }
});
