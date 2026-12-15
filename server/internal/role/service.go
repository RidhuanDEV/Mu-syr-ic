package role

import (
	"context"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/projection"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/sqlc"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/fault"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/model"
	"slices"
	"strings"
)

type Service struct {
	Pool    db.Connection
	Queries sqlc.Querier
}

func (s *Service) Get(ctx context.Context, id string) (model.Role, error) {
	if err := fault.UUID(id); err != nil {
		return model.Role{}, err
	}
	row, err := s.Queries.FindRole(ctx, id)
	if err != nil {
		return model.Role{}, fault.DB(err)
	}
	out := projection.Role(row)
	permissions, err := s.Queries.ListRolePermissions(ctx, id)
	if err != nil {
		return out, fault.DB(err)
	}
	for _, p := range permissions {
		out.Permissions = append(out.Permissions, model.RolePermission{Permission: model.NamedPermission{ID: p.ID, Name: p.Name}})
	}
	return out, nil
}
func (s *Service) List(ctx context.Context) ([]model.Role, error) {
	rows, err := s.Queries.ListRoles(ctx)
	if err != nil {
		return nil, fault.DB(err)
	}
	out := make([]model.Role, 0, len(rows))
	for _, row := range rows {
		value, err := s.Get(ctx, row.ID)
		if err != nil {
			return nil, err
		}
		out = append(out, value)
	}
	return out, nil
}
func (s *Service) Create(
	ctx context.Context,
	actor *model.Actor,
	name string,
) (model.Role, error) {
	_ = actor
	if err := fault.Name(name, 64); err != nil {
		return model.Role{}, err
	}
	if err := NotSystemName(SystemRoles, "role", strings.TrimSpace(name)); err != nil {
		return model.Role{}, err
	}
	run := func(q sqlc.Querier) (model.Role, error) {
		row, err := q.CreateRole(ctx, strings.TrimSpace(name))
		if err != nil {
			return model.Role{}, fault.DB(err)
		}
		return projection.Role(row), nil
	}
	var out model.Role
	if err := s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
		var err error
		out, err = run(q)
		return err
	}); err != nil {
		return model.Role{}, fault.DB(err)
	}
	return out, nil
}
func (s *Service) Update(
	ctx context.Context,
	actor *model.Actor,
	id string,
	name *string,
) (model.Role, error) {
	if err := fault.UUID(id); err != nil {
		return model.Role{}, err
	}
	if name != nil {
		if err := fault.Name(*name, 64); err != nil {
			return model.Role{}, err
		}
	}
	run := func(q sqlc.Querier) (model.Role, model.Role, error) {
		old, err := q.LockRole(ctx, id)
		if err != nil {
			return model.Role{}, model.Role{}, fault.DB(err)
		}
		if err = RoleWithinActor(ctx, q, actor, id); err != nil {
			return model.Role{}, model.Role{}, err
		}
		newName := old.Name
		if name != nil {
			newName = strings.TrimSpace(*name)
		}
		// Code depends on system role names (registration, root exemption), so they are fixed.
		if newName != old.Name {
			if err = NotSystemName(SystemRoles, "role", old.Name); err != nil {
				return model.Role{}, model.Role{}, err
			}
			if err = NotSystemName(SystemRoles, "role", newName); err != nil {
				return model.Role{}, model.Role{}, err
			}
		}
		row, err := q.UpdateRole(ctx, sqlc.UpdateRoleParams{ID: id, Name: newName})
		if err != nil {
			return model.Role{}, model.Role{}, fault.DB(err)
		}
		return projection.Role(old), projection.Role(row), nil
	}
	var out model.Role
	if err := s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
		var err error
		_, out, err = run(q)
		return err
	}); err != nil {
		return model.Role{}, fault.DB(err)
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
	run := func(q sqlc.Querier) (model.Role, error) {
		row, err := q.LockRole(ctx, id)
		if err != nil {
			return model.Role{}, fault.DB(err)
		}
		if err = NotSystemName(SystemRoles, "role", row.Name); err != nil {
			return model.Role{}, err
		}
		if err = RoleWithinActor(ctx, q, actor, id); err != nil {
			return model.Role{}, err
		}
		if err = q.DeleteRole(ctx, id); err != nil {
			return model.Role{}, fault.DB(err)
		}
		return projection.Role(row), nil
	}
	return fault.DB(s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
		_, err := run(q)
		return err
	}))
}


func (s *Service) Assign(
	ctx context.Context,
	actor *model.Actor,
	id string,
	ids []string,
) (model.Role, error) {
	if err := fault.UUID(id); err != nil {
		return model.Role{}, err
	}
	if len(ids) == 0 {
		return model.Role{}, fault.New(fault.Invalid, "permissionIds is required")
	}
	for _, v := range ids {
		if err := fault.UUID(v); err != nil {
			return model.Role{}, err
		}
	}
	ids = slices.Clone(ids)
	slices.Sort(ids)
	ids = slices.Compact(ids)
	run := func(q sqlc.Querier) (string, []string, error) {
		row, err := q.LockRole(ctx, id)
		if err != nil {
			return "", nil, fault.DB(err)
		}
		old, err := q.ListRolePermissionIDs(ctx, id)
		if err != nil {
			return "", nil, fault.DB(err)
		}
		// Unknown permissions are invalid input, reported before the privilege check.
		for _, v := range ids {
			if _, err = q.FindPermission(ctx, v); err != nil {
				if known, ok := fault.DB(err).(*fault.Error); ok && known.Kind == fault.Missing {
					return "", nil, fault.New(fault.Invalid, "Referenced record does not exist or is in use")
				}
				return "", nil, fault.DB(err)
			}
		}
		// Both the permissions being removed and the ones being granted must be within the actor's own.
		if err = PermissionsWithinActor(ctx, q, actor, old); err != nil {
			return "", nil, err
		}
		if err = PermissionsWithinActor(ctx, q, actor, ids); err != nil {
			return "", nil, err
		}
		holders, err := GuardSystemPermissionHolders(ctx, q)
		if err != nil {
			return "", nil, err
		}
		if err = q.ClearRolePermissions(ctx, id); err != nil {
			return "", nil, fault.DB(err)
		}
		for _, v := range ids {
			if err = q.AssignRolePermission(ctx, sqlc.AssignRolePermissionParams{RoleID: id, PermissionID: v}); err != nil {
				return "", nil, fault.DB(err)
			}
		}
		if err = holders(); err != nil {
			return "", nil, err
		}
		return row.Name, old, nil
	}
	var err error
		err = fault.DB(s.Pool.Transaction(ctx, func(q sqlc.Querier) error {
			_, _, err := run(q)
			return err
		}))
	if err != nil {
		return model.Role{}, err
	}
	return s.Get(ctx, id)
}

