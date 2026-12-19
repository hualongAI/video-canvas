CREATE TABLE IF NOT EXISTS ai_catalog_sync_batches (
    token            VARCHAR(64) PRIMARY KEY,
    channel_key      VARCHAR(64) NOT NULL,
    status           VARCHAR(16) NOT NULL,
    catalog_revision BIGINT NOT NULL DEFAULT 0,
    payload_json     JSONB NOT NULL,
    created_by       BIGINT NOT NULL DEFAULT 0,
    applied_by       BIGINT NOT NULL DEFAULT 0,
    rolled_back_by   BIGINT NOT NULL DEFAULT 0,
    expires_at       TIMESTAMPTZ NOT NULL,
    applied_at       TIMESTAMPTZ,
    rolled_back_at   TIMESTAMPTZ,
    created_at       TIMESTAMPTZ,
    updated_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ai_catalog_sync_batches_channel_key
    ON ai_catalog_sync_batches (channel_key);

CREATE INDEX IF NOT EXISTS idx_ai_catalog_sync_batches_status
    ON ai_catalog_sync_batches (status);

CREATE INDEX IF NOT EXISTS idx_ai_catalog_sync_batches_expires_at
    ON ai_catalog_sync_batches (expires_at);
