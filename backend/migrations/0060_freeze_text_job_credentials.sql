ALTER TABLE storyboard_split_jobs
    ADD COLUMN IF NOT EXISTS user_secret_name varchar(128) NOT NULL DEFAULT '';

ALTER TABLE marketing_step_runs
    ADD COLUMN IF NOT EXISTS user_secret_name varchar(128) NOT NULL DEFAULT '';
