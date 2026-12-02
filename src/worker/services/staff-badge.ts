export const staffBadge = {
  id: "staff-curtain-star",
  name: "守幕之星",
  image: "/icons/staff-curtain-star.webp",
};

export async function holdsStaffBadge(db: D1Database, userId: string) {
  const membership = await db.prepare(
    "SELECT 1 FROM staff_memberships WHERE user_id = ? AND status = 'active'",
  ).bind(userId).first();
  return membership !== null;
}
