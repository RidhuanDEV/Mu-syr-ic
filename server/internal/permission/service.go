package permission

import (
	"context"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/projection"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/sqlc"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/fault"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/model"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/role"
	"strings"
)

type Service struct {
	Pool    db.Connection
	Queries sqlc.Querier
}

func (s *Service) Get(ctx context.Context, id string) (model.Permission, error) {
	if err := fault.UUID(id); err != nil {
		return model.Permission{}, err
	}
	row, err := s.Queries.FindPermission(ctx, id)
	return projection.Permission(row), fault.DB(err)
}
func (s *Service) List(ctx context.Context) ([]model.Permission, error) {
	rows, err := s.Queries.ListPermissions(ctx)
	if err != nil {
		return nil, fault.DB(err)
	}
	out := make([]model.Permission, 0, len(rows))
	for _, r := range rows {
		out = append(out, projection.Permission(r))
	}
	return out, nil
}
func (s *Service) Create(
	ctx context.Context,
	actor *model.Actor,
	name string,
) (model.Permission, error) {
	_ = actor
	if err := fault.Name(name, 128); err != nil {
		return model.Permission{}, err
	}
	if err := role.NotSystemName(role.SystemPermissions, "permission", strings.TrimSpace(name)); err != nil {
		return model.Permission{}, err
	}
	run := func(q sqlc.Querier) (model.Permission, error) {
		row, err := q.CreatePermission(ctx, strings.TrimSpace(name))
		if err != nil {
			return model.Permission{}, fault.DB(err)
		}
		if err = role.GrantToPermissionManagers(ctx, q, row.ID); err != nil {
			return model.Permission{}, err
		}
		return projection.Permission(row), nil
	}
	var out model.Permission
	if err := s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
		var err error
		out, err = run(q)
		return err
	}); err != nil {
		return model.Permission{}, fault.DB(err)
	}
	return out, nil
}
func (s *Service) Update(
	ctx context.Context,
	actor *model.Actor,
	id string,
	name *string,
) (model.Permission, error) {
	if err := fault.UUID(id); err != nil {
		return model.Permission{}, err
	}
	if name != nil {
		if err := fault.Name(*name, 128); err != nil {
			return model.Permission{}, err
		}
	}
	run := func(q sqlc.Querier) (model.Permission, model.Permission, error) {
		old, err := q.LockPermission(ctx, id)
		if err != nil {
			return model.Permission{}, model.Permission{}, fault.DB(err)
		}
		newName := old.Name
		if name != nil {
			newName = strings.TrimSpace(*name)
		}
		if err = role.NotSystemName(role.SystemPermissions, "permission", old.Name); err != nil {
			return model.Permission{}, model.Permission{}, err
		}
		if err = role.NotSystemName(role.SystemPermissions, "permission", newName); err != nil {
			return model.Permission{}, model.Permission{}, err
		}
		if err = role.PermissionsWithinActor(ctx, q, actor, []string{id}); err != nil {
			return model.Permission{}, model.Permission{}, err
		}
		row, err := q.UpdatePermission(ctx, sqlc.UpdatePermissionParams{ID: id, Name: newName})
		if err != nil {
			return model.Permission{}, model.Permission{}, fault.DB(err)
		}
		return projection.Permission(old), projection.Permission(row), nil
	}
	var out model.Permission
	if err := s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
		var err error
		_, out, err = run(q)
		return err
	}); err != nil {
		return model.Permission{}, fault.DB(err)
	}
	return out, nil
}
func (s *Service) Delete(
	ctx context.Context,
	actor *model.Actor,
	id string,
) error {
	if err := fault.UUID(id); err != nil {
		return err
	}
	run := func(q sqlc.Querier) (model.Permission, error) {
		row, err := q.LockPermission(ctx, id)
		if err != nil {
			return model.Permission{}, fault.DB(err)
		}
		if err = role.NotSystemName(role.SystemPermissions, "permission", row.Name); err != nil {
			return model.Permission{}, err
		}
		if err = role.PermissionsWithinActor(ctx, q, actor, []string{id}); err != nil {
			return model.Permission{}, err
		}
		if err = q.DeletePermission(ctx, id); err != nil {
			return model.Permission{}, fault.DB(err)
		}
		return projection.Permission(row), nil
	}
	return fault.DB(s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
		_, err := run(q)
		return err
	}))
}
