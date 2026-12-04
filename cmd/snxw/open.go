package main

import (
	"fmt"
	"os/exec"
	"runtime"

	"github.com/snxwfairies/snxwboard/internal/config"
)

func runOpen() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	url := "http://" + cfg.Addr + "/#t=" + cfg.Token
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	if err := cmd.Start(); err != nil {
		fmt.Println("open this in your browser:", url)
		return nil
	}
	fmt.Println("opened the board at http://" + cfg.Addr + "/")
	return nil
}
