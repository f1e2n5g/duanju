import {expect,it} from "vitest";
import {db,inviteStaff,makeOwner,startClock} from "./helpers";
it("returns the level override, earned awards and former staff status for the signed-in member",async()=>{
  startClock();
  const owner=await makeOwner("ticketowner");
  const member=await inviteStaff(owner,{role_key:"support",scope_mode:"all"},"ticketsupport");
  const uid=await db().prepare("SELECT id FROM users WHERE login_name='ticketsupport'").first<string>("id");
  await db().batch([
    db().prepare("INSERT INTO member_level_overrides VALUES(?,20)").bind(uid),
    db().prepare("INSERT INTO achievement_badges VALUES('ticketaward','获奖','/icons/rank-1.webp',1)"),
    db().prepare("INSERT INTO achievement_grants VALUES('ticketaward',?)").bind(uid),
  ]);
  const read=async()=> (await member.get("/api/v1/me/ticket")).json.data;
  const active=await read();
  expect(active.level).toBe(20);
  expect(active.badges.map((b:{name:string})=>b.name)).toEqual(["获奖","守幕之星"]);
  expect(active.badges[1].former).toBe(false);
  await db().prepare("UPDATE staff_memberships SET status='removed' WHERE user_id=?").bind(uid).run();
  expect((await read()).badges[1].former).toBe(true);
});
