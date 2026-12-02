import { expect, it } from "vitest";
import { Client, makeOwner, startClock } from "./helpers";

it("only the site owner can read the stored Guangzhou trial snapshot", async () => {
  startClock();
  const owner = await makeOwner("ownergz");
  const adminPath = "/api/v1/admin/guangzhou";
  const publishPath = "/api/v1/internal/guangzhou/stats";
  const metrics = { members: 1, starts: 2, bytes: 30, hits: 1, segments: 2, requests: 3, errors: 0 };
  const snapshot = {
    collected_at: new Date().toISOString(),
    logging_since: null,
    free_bytes: 100,
    cache_bytes: 50,
    live: metrics,
    trial: metrics,
    days: [{ date: "2026-11-24", ...metrics }],
    peaks: [],
  };
  const visitor = new Client();
  expect((await visitor.get(adminPath)).status).toBe(401);
  expect((await owner.put(publishPath, snapshot)).status).toBe(403);
  expect((await owner.get(adminPath)).json.data).toBeNull();
  const headers = { "X-Guangzhou-Stats-Auth": "test-guangzhou-stats-secret" };
  expect((await visitor.put(publishPath, { ...snapshot, live: null }, headers)).status).toBe(422);
  expect((await visitor.put(publishPath, snapshot, headers)).status).toBe(200);
  const report = await owner.get(adminPath);
  expect(report.status).toBe(200);
  expect(report.headers.get("Cache-Control")).toContain("no-store");
  expect(report.json.data).toEqual(snapshot);
});
