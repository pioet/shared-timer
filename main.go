package main

import (
	"context"
	"embed"
	"flag"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"shared-timer/internal/hub"
	"shared-timer/internal/server"
)

//go:embed all:web
var embeddedWeb embed.FS

func main() {
	addr := flag.String("addr", envOrDefault("ADDR", ":8080"), "HTTP listen address (e.g. :8080 or 127.0.0.1:8080)")
	flag.Parse()

	webFS, err := fs.Sub(embeddedWeb, "web")
	if err != nil {
		log.Fatalf("failed to load embedded web assets: %v", err)
	}

	h := hub.New(hub.Config{})
	defer h.Close()

	srv := &http.Server{
		Addr:              *addr,
		Handler:           server.New(h, webFS),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("Shared Timer listening on http://localhost%s (addr=%s)", formatLocalHint(*addr), *addr)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("server error: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop

	log.Println("shutting down...")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func formatLocalHint(addr string) string {
	if len(addr) > 0 && addr[0] == ':' {
		return addr
	}
	return ""
}
