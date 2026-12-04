package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/snxwfairies/snxwboard/internal/config"
	"github.com/snxwfairies/snxwboard/internal/mcpboard"
)

func runMCP() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	backend := mcpboard.NewHTTPBackend(cfg.Addr, cfg.Token)
	fmt.Fprintf(os.Stderr, "snxwboard MCP: serving %s over stdio\n", cfg.Addr)
	return mcpboard.New(backend).Serve(ctx, os.Stdin, os.Stdout)
}
