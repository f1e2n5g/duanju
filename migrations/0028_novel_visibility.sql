-- 0028 小说可见范围（支持「仅站长可见」预览后再一键对外公开）
ALTER TABLE novels ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','owner_only'));
