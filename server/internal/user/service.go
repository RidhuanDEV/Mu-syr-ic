package user

import (
	"context"
	"database/sql"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/projection"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/sqlc"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/fault"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/model"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/role"
	"golang.org/x/crypto/bcrypt"
)

type Service struct {
	Pool    db.Connection
	Queries sqlc.Querier
	Roles *role.Service
}

func (s *Service) enrich(ctx context.Context, out *model.User) error {
	r, err := s.Roles.Get(ctx, out.RoleID)
	if err != nil {
		return err
	}
	permissions := make([]model.NamedPermission, 0, len(r.Permissions))
	for _, p := range r.Permissions {
		permissions = append(permissions, p.Permission)
	}
	out.Role = &model.UserRole{ID: r.ID, Name: r.Name, Permissions: permissions}
	_, _ = ctx, out
	return nil
}
func (s *Service) Get(ctx context.Context, id string) (model.User, error) {
	if err := fault.UUID(id); err != nil {
		return model.User{}, err
	}
	row, err := s.Queries.FindUser(ctx, id)
	if err != nil {
		return model.User{}, fault.DB(err)
	}
	out := projection.User(row)
	return out, s.enrich(ctx, &out)
}
func (s *Service) List(ctx context.Context, page, limit int, search, sortBy, orderBy string) ([]model.User, model.Pagination, error) {
	if page < 1 || limit < 1 || limit > 100 || int64(page-1)*int64(limit) > 2147483647 {
		return nil, model.Pagination{}, fault.New(fault.Invalid, "Invalid pagination")
	}
	if sortBy == "" || sortBy == "created_at" {
		sortBy = "createdAt"
	}
	switch sortBy {
	case "createdAt", "updatedAt", "email":
	default:
		return nil, model.Pagination{}, fault.New(fault.Invalid, "Invalid sortBy")
	}
	if orderBy == "" {
		orderBy = "asc"
	}
	if orderBy != "asc" && orderBy != "desc" {
		return nil, model.Pagination{}, fault.New(fault.Invalid, "Invalid orderBy")
	}
	total, err := s.Queries.CountUsers(ctx, search)
	if err != nil {
		return nil, model.Pagination{}, fault.DB(err)
	}
	rows, err := s.Queries.ListUsers(ctx, sqlc.ListUsersParams{Search: search, SortBy: sortBy, Direction: orderBy, PageLimit: int32(limit), PageOffset: int32((page - 1) * limit)})
	if err != nil {
		return nil, model.Pagination{}, fault.DB(err)
	}
	out := make([]model.User, 0, len(rows))
	for _, r := range rows {
		value := projection.User(r)
		if err = s.enrich(ctx, &value); err != nil {
			return nil, model.Pagination{}, err
		}
		out = append(out, value)
	}
	pages := (int(total) + limit - 1) / limit
	return out, model.Pagination{Page: page, Limit: limit, TotalItems: int(total), TotalPages: pages, HasNextPage: page < pages, HasPrevPage: page > 1}, nil
}
func (s *Service) Create(
	ctx context.Context,
	actor *model.Actor,
	b model.CreateUserBody,
) (model.User, error) {
	_ = actor
	if err := fault.Email(b.Email); err != nil {
		return model.User{}, err
	}
	if err := fault.UUID(b.RoleID); err != nil {
		return model.User{}, err
	}
	if len(b.Password) < 6 || len(b.Password) > 72 {
		return model.User{}, fault.New(fault.Invalid, "Password must contain 6-72 bytes")
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(b.Password), 12)
	if err != nil {
		return model.User{}, fault.DB(err)
	}
	run := func(q sqlc.Querier) (model.User, error) {
		params := sqlc.CreateUserParams{Lower: b.Email, Password: string(hash)}
		if err := role.RoleWithinActor(ctx, q, actor, b.RoleID); err != nil {
			return model.User{}, err
		}
		params.RoleID = b.RoleID
		row, err := q.CreateUser(ctx, params)
		if err != nil {
			return model.User{}, fault.DB(err)
		}
		return projection.User(row), nil
	}
	var out model.User
		err = fault.DB(s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
			var txErr error
			out, txErr = run(q)
			return txErr
		}))
	if err != nil {
		return model.User{}, err
	}
	return s.Get(ctx, out.ID)
}
func (s *Service) Update(
	ctx context.Context,
	actor *model.Actor,
	id string,
	b model.UpdateUserBody,
) (model.User, error) {
	_ = actor
	if err := fault.UUID(id); err != nil {
		return model.User{}, err
	}
	hasChanges := b.Email != nil
	hasChanges = hasChanges || b.RoleID != nil
	if !hasChanges {
		return model.User{}, fault.New(fault.Invalid, "No fields to update")
	}
	if b.Email != nil {
		if err := fault.Email(*b.Email); err != nil {
			return model.User{}, err
		}
	}
	if b.RoleID != nil {
		if err := fault.UUID(*b.RoleID); err != nil {
			return model.User{}, err
		}
	}
	run := func(q sqlc.Querier) (model.User, model.User, error) {
		old, err := q.LockUser(ctx, id)
		if err != nil {
			return model.User{}, model.User{}, fault.DB(err)
		}
		if err = role.RoleWithinActor(ctx, q, actor, old.RoleID); err != nil {
			return model.User{}, model.User{}, err
		}
		if b.RoleID != nil {
			if err = role.RoleWithinActor(ctx, q, actor, *b.RoleID); err != nil {
				return model.User{}, model.User{}, err
			}
		}
		roleChanged := b.RoleID != nil && *b.RoleID != old.RoleID
		holders := func() error { return nil }
		if roleChanged {
			if holders, err = role.GuardSystemPermissionHolders(ctx, q); err != nil {
				return model.User{}, model.User{}, err
			}
		}
		var email sql.NullString
		if b.Email != nil {
			email = sql.NullString{String: *b.Email, Valid: true}
		}
		params := sqlc.UpdateUserParams{ID: id, Email: email}
		params.RoleID = b.RoleID
		row, err := q.UpdateUser(ctx, params)
		if err != nil {
			return model.User{}, model.User{}, fault.DB(err)
		}
		if err = holders(); err != nil {
			return model.User{}, model.User{}, err
		}
		if roleChanged {
			if err = role.RevokeUserSessions(ctx, q, id); err != nil {
				return model.User{}, model.User{}, err
			}
		}
		return projection.User(old), projection.User(row), nil
	}
	var err error
		err = fault.DB(s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
			_, _, err := run(q)
			return err
		}))
	if err != nil {
		return model.User{}, err
	}
	return s.Get(ctx, id)
}
func (s *Service) Delete(
	ctx context.Context,
	actor *model.Actor,
	id string,
) error {
	if err := fault.UUID(id); err != nil {
		return err
	}
	if actor.ID == id {
		return fault.New(fault.Forbidden, "You cannot delete your own account.")
	}
	run := func(q sqlc.Querier) (model.User, error) {
		row, err := q.LockUser(ctx, id)
		if err != nil {
			return model.User{}, fault.DB(err)
		}
		if err = role.RoleWithinActor(ctx, q, actor, row.RoleID); err != nil {
			return model.User{}, err
		}
		holders, err := role.GuardSystemPermissionHolders(ctx, q)
		if err != nil {
			return model.User{}, err
		}
		if err = q.SoftDeleteUser(ctx, id); err != nil {
			return model.User{}, fault.DB(err)
		}
		if err = holders(); err != nil {
			return model.User{}, err
		}
		if err = q.RevokeUserRefreshFamilies(ctx, id); err != nil {
			return model.User{}, fault.DB(err)
		}
		if err = q.RevokeUserAuthRefreshTokens(ctx, id); err != nil {
			return model.User{}, fault.DB(err)
		}
		return projection.User(row), nil
	}
	return fault.DB(s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
		_, err := run(q)
		return err
	}))
}
