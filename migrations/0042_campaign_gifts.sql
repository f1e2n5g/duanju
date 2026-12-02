-- A successful claim also grants the associated merchandise without spending points.
CREATE TABLE campaign_gifts (
  campaign_id TEXT PRIMARY KEY REFERENCES campaigns(id),
  reward_id TEXT NOT NULL UNIQUE REFERENCES rewards(id)
);
