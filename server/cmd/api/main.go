package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/app"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/config"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/httpapi"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/music"
)

func main() {
	if err := run(); err != nil {
		slog.Error("api failed", "error", err)
		os.Exit(1)
	}
}
func run() error {
	if err := config.LoadEnvironment(".env"); err != nil {
		return err
	}
	c, err := config.Load()
	if err != nil {
		return err
	}
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(logger)
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	initCtx, stopInit := context.WithTimeout(ctx, 10*time.Second)
	defer stopInit()
	pool, err := db.ConnectProvider(initCtx, c.DatabaseProvider, c.DatabaseURL)
	if err != nil {
		return fmt.Errorf("database connection: %w", err)
	}
	defer pool.Close()
	services := app.New(
		c,
		pool,
		logger,
	)
	server, err := httpapi.NewServer(
		c,
		pool,
		services,
		logger,
	)
	if err != nil {
		return err
	}
	// The download runner shares the API's shutdown signal and finishes (handing back unfinished jobs)
	// before the database pool closes.
	runnerDone := make(chan struct{})
	if c.MusicJobsEnabled && services.Music.Queries != nil {
		runner := &music.Runner{Queries: services.Music.Queries, Engine: app.MusicEngine(c), Logger: logger.With("component", "music-runner"), Live: services.Music.Live, Store: services.Music.Store, Concurrency: c.MusicWorkerConcurrency}
		go func() { defer close(runnerDone); runner.Run(ctx) }()
		logger.Info("music download runner started", "concurrency", c.MusicWorkerConcurrency)
	} else {
		close(runnerDone)
	}
	defer func() { cancel(); <-runnerDone }()
	if services.Music.Shared != nil {
		defer services.Music.Shared.Close()
	}
	var handler http.Handler = server.Router
	httpServer := &http.Server{Addr: fmt.Sprintf(":%d", c.Port), Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 1 << 20}
	logger.Info("HTTP server listening", "port", c.Port)
	return serve(ctx, httpServer, httpServer.ListenAndServe)
}

// Wait for active requests before run closes the database and storage dependencies.
func serve(ctx context.Context, server *http.Server, listen func() error) error {
	finished := make(chan error, 1)
	go func() { finished <- listen() }()
	select {
	case err := <-finished:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		err := server.Shutdown(shutdownCtx)
		if err != nil {
			_ = server.Close()
		}
		listenErr := <-finished
		if err != nil {
			return fmt.Errorf("HTTP shutdown: %w", err)
		}
		if !errors.Is(listenErr, http.ErrServerClosed) {
			return listenErr
		}
		return nil
	}
}
