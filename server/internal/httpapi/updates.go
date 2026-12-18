package httpapi

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"net/http"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/updates"
	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
)

type UpdateCheckInput struct {
	Platform    string `query:"platform" required:"true" enum:"windows,darwin,macos,linux,android" doc:"Client OS platform"`
	Arch        string `query:"arch" maxLength:"32" doc:"CPU architecture (x86_64, aarch64, armv7, universal)"`
	Version     string `query:"version" required:"true" minLength:"1" maxLength:"40" doc:"Installed app version"`
	VersionCode int    `query:"version_code" minimum:"0" maximum:"2147483647" doc:"Android numeric versionCode (optional)"`
}

type TauriUpdateInput struct {
	Target         string `path:"target" minLength:"1" maxLength:"32" doc:"Tauri target OS (windows, darwin, linux)"`
	Arch           string `path:"arch" minLength:"1" maxLength:"32" doc:"Tauri CPU arch (x86_64, aarch64)"`
	CurrentVersion string `path:"current_version" minLength:"1" maxLength:"40" doc:"Installed SemVer string"`
}

type UpdateRefreshInput struct {
	Secret string `header:"X-Update-Refresh-Secret" doc:"Shared CI webhook secret"`
}

func (s *Server) updatesService() *updates.Service {
	if s.Updates != nil {
		return s.Updates
	}
	return &updates.Service{
		DesktopRepo: s.Config.UpdatesDesktopRepo,
		AndroidRepo: s.Config.UpdatesAndroidRepo,
		GitHubToken: s.Config.UpdatesGitHubToken,
	}
}

func (s *Server) mountUpdates() {
	register[UpdateCheckInput, updates.CheckResult](s, "updates.check", func(ctx context.Context, in *UpdateCheckInput, _ *Actor) (Success[updates.CheckResult], error) {
		res, err := s.updatesService().Check(ctx, updates.CheckRequest{
			Platform:           in.Platform,
			Arch:               in.Arch,
			CurrentVersion:     in.Version,
			CurrentVersionCode: in.VersionCode,
		})
		if err != nil {
			return Success[updates.CheckResult]{}, &APIError{Status: http.StatusBadGateway, Message: "Could not check for updates right now.", Errors: []string{}}
		}
		return ok(res), nil
	})

	huma.Register(s.Docs, s.operation("updates.tauri"), func(ctx context.Context, in *TauriUpdateInput) (*huma.StreamResponse, error) {
		upd, err := s.updatesService().CheckTauri(ctx, in.Target, in.Arch, in.CurrentVersion)
		if err != nil {
			return nil, apiError(&APIError{Status: http.StatusBadRequest, Message: "Unsupported updater target.", Errors: []string{}})
		}
		return &huma.StreamResponse{Body: func(hctx huma.Context) {
			_, w := humachi.Unwrap(hctx)
			w.Header().Set("Cache-Control", "public, max-age=300")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			if upd == nil {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			payload, err := json.Marshal(upd)
			if err != nil {
				http.Error(w, "internal error", http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload)
		}}, nil
	})

	register[UpdateRefreshInput, Status](s, "updates.refresh", func(ctx context.Context, in *UpdateRefreshInput, _ *Actor) (Success[Status], error) {
		expected := s.Config.UpdatesRefreshSecret
		if expected == "" || subtle.ConstantTimeCompare([]byte(in.Secret), []byte(expected)) != 1 {
			return Success[Status]{}, &APIError{Status: http.StatusForbidden, Message: "Forbidden", Errors: []string{}}
		}
		if err := s.updatesService().Refresh(ctx); err != nil {
			s.Logger.Warn("updates cache refresh had partial errors", "error", err)
		}
		return ok(Status{Status: "ok"}), nil
	})
}
