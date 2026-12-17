-- +goose Up
CREATE TABLE roles (
 id char(36) PRIMARY KEY DEFAULT (uuid()), name varchar(64) NOT NULL UNIQUE,
 created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE TABLE permissions (
 id char(36) PRIMARY KEY DEFAULT (uuid()), name varchar(128) NOT NULL UNIQUE,
 created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE TABLE role_permissions (
 role_id char(36) NOT NULL, permission_id char(36) NOT NULL, PRIMARY KEY (role_id,permission_id),
 FOREIGN KEY(role_id) REFERENCES roles(id) ON DELETE CASCADE,
 FOREIGN KEY(permission_id) REFERENCES permissions(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE TABLE users (
 id char(36) PRIMARY KEY DEFAULT (uuid()), email varchar(255) NOT NULL UNIQUE, password varchar(255) NOT NULL,
 role_id char(36) NOT NULL,
 deleted_at datetime(3), created_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 FOREIGN KEY(role_id) REFERENCES roles(id) ON DELETE RESTRICT,
 INDEX users_role_id_idx(role_id),
 CONSTRAINT users_email_lower CHECK(email = lower(email))
) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
-- +goose Down
DROP TABLE users;
DROP TABLE role_permissions;
DROP TABLE permissions;
DROP TABLE roles;
