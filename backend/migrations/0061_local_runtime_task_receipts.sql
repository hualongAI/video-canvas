CREATE TABLE IF NOT EXISTS local_runtime_task_receipts (
    id                BIGSERIAL PRIMARY KEY,
    user_id           BIGINT NOT NULL,
    idempotency_key   VARCHAR(128) NOT NULL,
    model_key         VARCHAR(128) NOT NULL,
    status            VARCHAR(16) NOT NULL,
    generation_status VARCHAR(16) NOT NULL DEFAULT '',
    memory_status     VARCHAR(16) NOT NULL DEFAULT '',
    provider_task_id  VARCHAR(128) NOT NULL DEFAULT '',
    recoverable       BOOLEAN NOT NULL DEFAULT FALSE,
    error_code        VARCHAR(64) NOT NULL DEFAULT '',
    error_message     VARCHAR(512) NOT NULL DEFAULT '',
    version           BIGINT NOT NULL DEFAULT 1,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uk_local_runtime_user_idem
    ON local_runtime_task_receipts (user_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_local_runtime_user_created
    ON local_runtime_task_receipts (user_id, created_at DESC);

-- 删除画布凭据引用只做软删除，保留 user_id + secret_name 归属，
-- 让已冻结的 pending 任务仍可按原 Key 重试，避免换用当前默认 Key。
ALTER TABLE user_hualong_credentials
    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_user_hualong_credentials_deleted_at
    ON user_hualong_credentials (deleted_at);
