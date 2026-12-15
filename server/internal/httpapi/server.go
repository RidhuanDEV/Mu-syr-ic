package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/app"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/config"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/model"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/ratelimit"
	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"
)

type requestIDKey struct{}

var validRequestID = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

type statusWriter struct {
	http.ResponseWriter
	status     int
	wrote      bool
	endpointID string
	actorID    string
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *statusWriter) WriteHeader(status int) {
	if w.wrote {
		return
	}
	w.status = status
	w.wrote = true
	w.ResponseWriter.WriteHeader(status)
}
func (w *statusWriter) Write(data []byte) (int, error) {
	if !w.wrote {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(data)
}

func requestID(ctx context.Context) string { v, _ := ctx.Value(requestIDKey{}).(string); return v }

type Server struct {
	Config config.Config
	DB     db.Connection
	app.Services
	Limiter    *ratelimit.Limiter
	Policies   map[EndpointID]Endpoint
	Router     chi.Router
	Docs       huma.API
	registered map[EndpointID]struct{}
	Logger     *slog.Logger
}

func NewServer(
	c config.Config,
	pool db.Connection,
	services app.Services,
	logger *slog.Logger,
) (*Server, error) {
	missing := logger == nil
	missing = missing || services.Auth == nil || services.Users == nil
	missing = missing || services.Roles == nil || services.Permissions == nil
	if missing {
		return nil, fmt.Errorf("HTTP dependencies are required")
	}
	policies, err := Resolve(c)
	if err != nil {
		return nil, err
	}
	r := chi.NewRouter()
	docsCfg := huma.DefaultConfig("Modular Go Backend", "1.0.0")
	docsCfg.OpenAPIPath = ""
	docsCfg.DocsPath = ""
	docsCfg.SchemasPath = ""
	docsCfg.CreateHooks = nil
	docsCfg.Components.SecuritySchemes = map[string]*huma.SecurityScheme{"bearer": {Type: "http", Scheme: "bearer", BearerFormat: "JWT"}}
	limiter := ratelimit.New(
		c.RedisNamespace,
	)
	s := &Server{
		Config:     c,
		DB:         pool,
		Services:   services,
		Limiter:    limiter,
		Policies:   policies,
		Router:     r,
		Docs:       humachi.New(r, docsCfg),
		registered: map[EndpointID]struct{}{},
		Logger:     logger,
	}
	r.Use(s.middleware)
	s.mount()
	// The UI lives at /docs; a trailing slash would otherwise be a 404.
	r.Get("/docs/", func(w http.ResponseWriter, req *http.Request) {
		target := "/docs"
		if req.URL.RawQuery != "" {
			target += "?" + req.URL.RawQuery
		}
		http.Redirect(w, req, target, http.StatusMovedPermanently)
	})
	s.documentErrors()
	if len(s.registered) != len(Definitions) {
		return nil, fmt.Errorf("registry coverage: mounted %d of %d endpoints", len(s.registered), len(Definitions))
	}
	return s, nil
}
func (s *Server) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		tracked := &statusWriter{ResponseWriter: w, status: http.StatusOK}
		id := r.Header.Get("X-Request-ID")
		if !validRequestID.MatchString(id) {
			random := make([]byte, 16)
			if _, err := rand.Read(random); err == nil {
				id = hex.EncodeToString(random)
			} else {
				id = fmt.Sprintf("%d", time.Now().UnixNano())
			}
		}
		w.Header().Set("X-Request-ID", id)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Permissions-Policy", "geolocation=(), microphone=(), camera=()")
		if r.URL.Path == "/docs" {
			w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'")
		} else {
			w.Header().Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
		}
		if s.Config.Environment == "production" {
			w.Header().Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		}
		if s.Config.DocsDisabled && strings.HasPrefix(r.URL.Path, "/docs") {
			writeError(w, &APIError{Status: http.StatusNotFound, Message: "Not found", Errors: []string{}})
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			if _, ok := s.Config.CORSOrigins[origin]; ok {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Vary", "Origin")
				w.Header().Set("Access-Control-Expose-Headers", "X-Request-ID,X-Next-Cursor")
				w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Authorization,Content-Type,X-Request-ID,Last-Event-ID,X-Requested-With")
				// Cookie mode sends the refresh cookie cross-origin, which needs credentialed CORS
				// with the exact origin allowlist (never a wildcard).
				if s.Config.RefreshTransport == "cookie" {
					w.Header().Set("Access-Control-Allow-Credentials", "true")
				}
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		defer func() {
			if recovered := recover(); recovered != nil {
				s.Logger.Error("panic recovered", "error", recovered, "requestId", id)
				writeError(tracked, internal())
			}
			operation := tracked.endpointID
			if operation == "" {
				operation = "unmapped"
			}
			traceID, spanID := "", ""
			s.Logger.Info("http request", "method", r.Method, "status", tracked.status, "endpointId", operation, "actorId", tracked.actorID, "requestId", id, "durationMs", time.Since(start).Milliseconds(), "traceId", traceID, "spanId", spanID)
		}()
		timeout := 30 * time.Second
		if r.URL.Path == "/api/notifications/stream" {
			timeout = 14 * time.Minute
		}
		bounded, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		next.ServeHTTP(tracked, r.WithContext(context.WithValue(bounded, requestIDKey{}, id)))
	})
}
func (s *Server) clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if s.Config.TrustProxyHops > 0 {
		parts := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
		if len(parts) >= s.Config.TrustProxyHops {
			candidate := strings.TrimSpace(parts[len(parts)-s.Config.TrustProxyHops])
			if parsed := net.ParseIP(candidate); parsed != nil {
				return parsed.String()
			}
		}
	}
	return host
}

type Actor = model.Actor
