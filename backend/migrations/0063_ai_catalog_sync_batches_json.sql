-- 目录同步批次保存模型配置原文快照；JSONB 会重排对象键，应用和回滚后无法原样恢复参数顺序。
-- 改成 PostgreSQL json（文本存储）以保留原始键顺序；旧批次仅剩预览记录，转换不影响业务状态。
ALTER TABLE ai_catalog_sync_batches
    ALTER COLUMN payload_json TYPE json
    USING payload_json::text::json;
