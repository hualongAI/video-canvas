CREATE TABLE IF NOT EXISTS user_hualong_credentials (
    id varchar(128) PRIMARY KEY,
    user_id bigint NOT NULL,
    external_id varchar(128) NOT NULL,
    name varchar(128) NOT NULL,
    masked_key varchar(64) NOT NULL,
    secret_name varchar(128) NOT NULL,
    group_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    group_names jsonb NOT NULL DEFAULT '[]'::jsonb,
    usages jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_hualong_credentials_user_id
    ON user_hualong_credentials (user_id);

CREATE UNIQUE INDEX IF NOT EXISTS uk_hualong_credential_external
    ON user_hualong_credentials (user_id, external_id);

CREATE TABLE IF NOT EXISTS user_hualong_credential_defaults (
    user_id bigint NOT NULL,
    usage varchar(16) NOT NULL,
    credential_id varchar(128) NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, usage)
);

CREATE TABLE IF NOT EXISTS user_hualong_legacy_migrations (
    user_id bigint PRIMARY KEY,
    migrated_at timestamptz NOT NULL,
    legacy_secret_sha varchar(64) NOT NULL
);
