ALTER TABLE users ADD COLUMN IF NOT EXISTS hualong_user_id bigint;
CREATE UNIQUE INDEX IF NOT EXISTS uk_users_hualong_user_id
    ON users (hualong_user_id) WHERE hualong_user_id IS NOT NULL;
