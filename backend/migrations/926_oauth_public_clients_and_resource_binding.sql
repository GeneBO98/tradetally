-- Migration 926: OAuth public clients and resource-bound tokens (remote MCP server)
--
-- MCP clients (Claude, ChatGPT, Cursor, ...) connect without a prior
-- relationship. They identify themselves with a Client ID Metadata Document
-- (an HTTPS URL used as client_id) or register through Dynamic Client
-- Registration (RFC 7591). Both are public clients: no client secret, PKCE
-- S256 mandatory. Tokens are bound to the resource (RFC 8707) they were
-- requested for so the MCP endpoint only accepts tokens issued for itself.

-- Public clients have no secret.
ALTER TABLE oauth_clients ALTER COLUMN client_secret_hash DROP NOT NULL;

-- How the client authenticates at the token endpoint. Existing clients were
-- all created by administrators with a secret.
ALTER TABLE oauth_clients
  ADD COLUMN IF NOT EXISTS token_endpoint_auth_method VARCHAR(32) NOT NULL DEFAULT 'client_secret_post';

-- admin = created in the admin UI, dynamic = RFC 7591 registration,
-- metadata_document = Client ID Metadata Document (client_id is an https URL).
ALTER TABLE oauth_clients
  ADD COLUMN IF NOT EXISTS registration_type VARCHAR(32) NOT NULL DEFAULT 'admin';

-- When a metadata-document client must be re-fetched.
ALTER TABLE oauth_clients
  ADD COLUMN IF NOT EXISTS metadata_expires_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'oauth_clients_token_endpoint_auth_method_check'
  ) THEN
    ALTER TABLE oauth_clients ADD CONSTRAINT oauth_clients_token_endpoint_auth_method_check
      CHECK (token_endpoint_auth_method IN ('none', 'client_secret_post', 'client_secret_basic'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'oauth_clients_registration_type_check'
  ) THEN
    ALTER TABLE oauth_clients ADD CONSTRAINT oauth_clients_registration_type_check
      CHECK (registration_type IN ('admin', 'dynamic', 'metadata_document'));
  END IF;

  -- A confidential client must have a secret; a public one must not.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'oauth_clients_secret_matches_auth_method_check'
  ) THEN
    ALTER TABLE oauth_clients ADD CONSTRAINT oauth_clients_secret_matches_auth_method_check
      CHECK (
        (token_endpoint_auth_method = 'none' AND client_secret_hash IS NULL) OR
        (token_endpoint_auth_method <> 'none' AND client_secret_hash IS NOT NULL)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_oauth_clients_registration_type
  ON oauth_clients(registration_type, created_at)
  WHERE registration_type <> 'admin';

-- RFC 8707 resource indicator carried from the authorization request to the
-- issued tokens. NULL for tokens issued to existing (OIDC sign-in) clients.
ALTER TABLE oauth_authorization_codes ADD COLUMN IF NOT EXISTS resource TEXT;
ALTER TABLE oauth_access_tokens ADD COLUMN IF NOT EXISTS resource TEXT;
ALTER TABLE oauth_refresh_tokens ADD COLUMN IF NOT EXISTS resource TEXT;

COMMENT ON COLUMN oauth_clients.token_endpoint_auth_method IS 'none (public client, PKCE only), client_secret_post or client_secret_basic';
COMMENT ON COLUMN oauth_clients.registration_type IS 'admin, dynamic (RFC 7591) or metadata_document (client_id is an https URL)';
COMMENT ON COLUMN oauth_clients.metadata_expires_at IS 'When a metadata_document client is re-fetched from its client_id URL';
COMMENT ON COLUMN oauth_access_tokens.resource IS 'RFC 8707 resource (audience) the token was issued for';
