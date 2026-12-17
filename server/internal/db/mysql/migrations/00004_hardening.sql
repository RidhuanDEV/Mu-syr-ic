-- +goose Up
CREATE TABLE refresh_families (
 id char(36) PRIMARY KEY, user_id char(36) NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
 created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), expires_at datetime(3) NOT NULL, revoked_at datetime(3)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
INSERT INTO refresh_families(id,user_id,created_at,expires_at,revoked_at)
 SELECT family_id,user_id,MIN(created_at),MAX(expires_at),
 CASE WHEN SUM(CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END)=0 THEN MAX(revoked_at) ELSE NULL END
 FROM auth_refresh_tokens GROUP BY family_id,user_id;
CREATE INDEX refresh_families_retention_idx ON refresh_families(revoked_at,expires_at);
ALTER TABLE auth_refresh_tokens ADD CONSTRAINT refresh_tokens_family_fk FOREIGN KEY(family_id) REFERENCES refresh_families(id) ON DELETE CASCADE;
-- +goose Down
ALTER TABLE auth_refresh_tokens DROP FOREIGN KEY refresh_tokens_family_fk;
DROP TABLE refresh_families;
