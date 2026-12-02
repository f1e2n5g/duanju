ALTER TABLE content_revisions ADD COLUMN pending_asset_id TEXT;
ALTER TABLE content_revisions ADD COLUMN processing_error TEXT;
CREATE INDEX revisions_pending_asset ON content_revisions(pending_asset_id) WHERE pending_asset_id IS NOT NULL;
-- Submitted metadata remains frozen. The worker may resolve an explicitly bound upload once.
DROP TRIGGER revisions_frozen_after_submit;
CREATE TRIGGER revisions_frozen_after_submit BEFORE UPDATE OF title,synopsis,body_text,access_mode,rights_source,ai_declaration ON content_revisions
WHEN OLD.review_status != 'draft'
BEGIN SELECT RAISE(ABORT,'INVALID_STATE_TRANSITION'); END;
CREATE TRIGGER revisions_media_frozen BEFORE UPDATE OF media_version_id ON content_revisions
WHEN OLD.review_status != 'draft' AND NOT (
  OLD.review_status='submitted' AND OLD.pending_asset_id IS NOT NULL AND NEW.pending_asset_id IS NULL
  AND OLD.media_version_id IS NULL AND (
    (NEW.review_status='draft' AND NEW.media_version_id IS NULL)
    OR (NEW.review_status='submitted' AND EXISTS (
      SELECT 1 FROM media_versions v JOIN media_assets a ON a.id=v.asset_id
      WHERE v.id=NEW.media_version_id AND v.processing_status='ready'
      AND a.content_id=OLD.content_id AND a.id=OLD.pending_asset_id
    ))
  )
)
BEGIN SELECT RAISE(ABORT,'INVALID_STATE_TRANSITION'); END;
