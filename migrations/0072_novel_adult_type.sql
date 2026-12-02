-- 0072 小说限制级（成人文学）标记；官方小说改为同人类型（类型可在后台调整）
ALTER TABLE novels ADD COLUMN is_adult INTEGER NOT NULL DEFAULT 0 CHECK (is_adult IN (0,1));
UPDATE novels SET origin = 'fan', updated_at = CAST(strftime('%s','now') AS INTEGER) * 1000
 WHERE id IN ('nv_o31c7jcwq6uan5zpmvebgfnx', 'nv_65hx54fs52e4sy9vhmw8hzeu5r') AND origin = 'official';
