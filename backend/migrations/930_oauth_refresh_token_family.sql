-- Migration 930: refresh-token families for reuse detection (remote MCP server)
--
-- Public OAuth clients (MCP connectors) rotate their refresh token on every
-- use. When a refresh token that was already rotated away is presented
-- again, it has leaked, and the whole grant is revoked (RFC 9700 section
-- 4.14.2). family_id links each rotated token to the grant's first refresh
-- token; NULL means the row is itself the first token of its grant.

ALTER TABLE oauth_refresh_tokens ADD COLUMN IF NOT EXISTS family_id UUID;

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_family_id
  ON oauth_refresh_tokens(family_id)
  WHERE family_id IS NOT NULL;

-- Expired access tokens are kept while a refresh token references them
-- (see oauth2.service cleanupExpired); this makes that check an index scan.
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_access_token_id
  ON oauth_refresh_tokens(access_token_id);

COMMENT ON COLUMN oauth_refresh_tokens.family_id IS 'First refresh token of the rotated grant (NULL on that first token); used to revoke the grant when a rotated-away token is replayed';
