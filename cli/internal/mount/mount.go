package mount

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	nfs "github.com/willscott/go-nfs"
	nfshelper "github.com/willscott/go-nfs/helpers"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/config"
)

type Options struct {
	DriveID      string
	MountPath    string
	ReadOnly     bool
	CacheBytes   int64
	CacheDir     string
	Port         int
	NoOSMount    bool
	OpenInFinder bool
	// Mounted runs after the OS has attached and registered the volume.
	Mounted func(string)
	// Detached signals an external eject. Never unmount a replacement volume.
	Detached <-chan struct{}
	Protocol string // "auto" (default: webdav on Windows, nfs on macOS/Linux), "nfs", or "webdav"
}

func isWindowsDriveLetter(p string) bool {
	return len(p) == 2 && p[1] == ':' && ((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z'))
}

// Run starts a pure-Go loopback filesystem server backed by OpenDriveFS:
// - macOS / Linux: loopback NFSv3 (no macFUSE kernel extensions required)
// - Windows: loopback WebDAV (works out of the box on Windows 10/11 Home & Pro via net use)
func Run(ctx context.Context, api *client.Client, opts Options) error {
	proto := strings.ToLower(strings.TrimSpace(opts.Protocol))
	if proto == "" || proto == "auto" {
		if runtime.GOOS == "windows" {
			proto = "webdav"
		} else {
			proto = "nfs"
		}
	}

	mountTarget := opts.MountPath
	if runtime.GOOS == "windows" {
		if mountTarget == "" {
			mountTarget = "O:"
		}
		mountTarget = strings.TrimRight(mountTarget, "\\/")
		if isWindowsDriveLetter(mountTarget) {
			mountTarget = strings.ToUpper(mountTarget)
		}
	} else {
		var err error
		mountTarget, err = filepath.Abs(mountTarget)
		if err != nil {
			return err
		}
		if !opts.NoOSMount {
			if err := os.MkdirAll(mountTarget, 0o755); err != nil {
				return fmt.Errorf("failed to create mount directory %s: %w", mountTarget, err)
			}
		}
	}

	cacheDir := opts.CacheDir
	var err error
	if cacheDir == "" {
		cacheDir, err = config.DefaultCacheDir()
		if err != nil {
			return err
		}
	}
	cache, err := NewChunkCache(cacheDir, opts.CacheBytes)
	if err != nil {
		return err
	}

	odfs, err := NewOpenDriveFS(api, opts.DriveID, opts.ReadOnly, cache)
	if err != nil {
		return fmt.Errorf("failed to initialize OpenDrive filesystem: %w", err)
	}
	defer odfs.Close()

	listenAddr := fmt.Sprintf("127.0.0.1:%d", opts.Port)
	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return fmt.Errorf("failed to listen on loopback port: %w", err)
	}
	defer listener.Close()

	tcpAddr := listener.Addr().(*net.TCPAddr)
	port := tcpAddr.Port

	errCh := make(chan error, 1)
	var httpSrv *http.Server

	if proto == "webdav" {
		httpSrv = &http.Server{Handler: NewWebDAVHandler(odfs)}
		go func() {
			if serveErr := httpSrv.Serve(listener); serveErr != nil && serveErr != http.ErrServerClosed {
				errCh <- serveErr
			}
		}()
	} else {
		handler := nfshelper.NewNullAuthHandler(odfs)
		cacheHandler := nfshelper.NewCachingHandler(handler, 4096)
		go func() {
			errCh <- nfs.Serve(listener, cacheHandler)
		}()
	}

	if !opts.NoOSMount {
		if err := osMount(proto, port, mountTarget, opts.ReadOnly); err != nil {
			return fmt.Errorf("%s server listening on 127.0.0.1:%d, but OS mount failed: %w\nTip: you can mount manually or run with --no-os-mount", strings.ToUpper(proto), port, err)
		}
		_ = config.RegisterMount(config.MountRecord{
			MountPath:     mountTarget,
			Drive:         opts.DriveID,
			BaseURL:       api.BaseURL,
			Port:          port,
			PID:           os.Getpid(),
			SharedProcess: opts.Detached != nil,
			ReadOnly:      opts.ReadOnly,
			CacheDir:      cacheDir,
			StartedAt:     time.Now(),
		})
		fmt.Printf("Mounted drive '%s' at %s (%s loopback 127.0.0.1:%d, read_only=%v)\n", opts.DriveID, mountTarget, strings.ToUpper(proto), port, opts.ReadOnly)
		if opts.Mounted != nil {
			opts.Mounted(mountTarget)
		}
		if opts.OpenInFinder {
			if runtime.GOOS == "darwin" {
				_ = exec.Command("open", "-R", mountTarget).Start()
				fmt.Println("Tip: Finder opened with your drive selected — press Control+Command+T (⌃⌘T) to pin it to your left sidebar!")
			} else if runtime.GOOS == "windows" {
				_ = exec.Command("explorer", mountTarget+`\\`).Start()
				fmt.Printf("Tip: File Explorer opened %s\\ — right-click the drive and select 'Pin to Quick access'!\n", mountTarget)
			}
		}
		fmt.Println("Press Ctrl+C or run 'opendrive unmount " + mountTarget + "' to unmount cleanly.")
	} else {
		fmt.Printf("OpenDrive %s server serving drive '%s' on 127.0.0.1:%d (read_only=%v)\n", strings.ToUpper(proto), opts.DriveID, port, opts.ReadOnly)
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	detached := false
	select {
	case <-ctx.Done():
	case <-sigCh:
	case <-opts.Detached:
		detached = true
	case serveErr := <-errCh:
		if serveErr != nil {
			return serveErr
		}
	}

	if httpSrv != nil {
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutCtx)
	}
	if !opts.NoOSMount {
		if !detached {
			_ = osUnmount(mountTarget, false)
		}
		_ = config.UnregisterMountIfOwner(mountTarget, os.Getpid(), port)
	}
	return nil
}

func osMount(proto string, port int, mountPath string, readOnly bool) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		if proto == "webdav" {
			// Ensure Windows WebClient service is running (best effort)
			_ = exec.Command("net", "start", "WebClient").Run()
			targetURL := fmt.Sprintf("http://127.0.0.1:%d/", port)
			cmd = exec.Command("net", "use", mountPath, targetURL)
		} else {
			cmd = exec.Command("mount", "-o", "anon", fmt.Sprintf(`\\127.0.0.1\`), mountPath)
		}
	case "darwin":
		if proto == "webdav" {
			cmd = exec.Command("mount_webdav", fmt.Sprintf("http://127.0.0.1:%d/", port), mountPath)
		} else {
			opts := fmt.Sprintf("nolocks,vers=3,tcp,rsize=131072,wsize=131072,port=%d,mountport=%d", port, port)
			if readOnly {
				opts += ",rdonly"
			}
			cmd = exec.Command("mount_nfs", "-o", opts, "127.0.0.1:/", mountPath)
		}
	default:
		opts := fmt.Sprintf("nolock,vers=3,tcp,port=%d,mountport=%d", port, port)
		if readOnly {
			opts += ",ro"
		}
		cmd = exec.Command("mount", "-t", "nfs", "-o", opts, "127.0.0.1:/", mountPath)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, string(out))
	}
	return nil
}

func osUnmount(mountPath string, force bool) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		target := strings.TrimRight(mountPath, `\/`)
		if force {
			cmd = exec.Command("net", "use", target, "/delete", "/y")
		} else {
			cmd = exec.Command("net", "use", target, "/delete")
		}
	case "darwin":
		if force {
			cmd = exec.Command("diskutil", "unmount", "force", mountPath)
		} else {
			cmd = exec.Command("umount", mountPath)
		}
	default:
		if force {
			cmd = exec.Command("umount", "-f", mountPath)
		} else {
			cmd = exec.Command("umount", mountPath)
		}
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, string(out))
	}
	return nil
}

// Unmount unmounts an active OpenDrive mountpoint and signals its daemon to exit.
func Unmount(mountPath string, force bool) error {
	target := mountPath
	if runtime.GOOS == "windows" {
		target = strings.ToUpper(strings.TrimRight(mountPath, `\/`))
	} else {
		absMount, err := filepath.Abs(mountPath)
		if err != nil {
			return err
		}
		target = absMount
	}

	mounts, _ := config.LoadMounts()
	var matched *config.MountRecord
	for i := range mounts {
		if strings.EqualFold(mounts[i].MountPath, target) {
			matched = &mounts[i]
			break
		}
	}

	if err := osUnmount(target, force); err != nil && !force {
		return err
	}

	if matched != nil && !matched.SharedProcess && matched.PID > 0 && matched.PID != os.Getpid() {
		if proc, err := os.FindProcess(matched.PID); err == nil {
			if runtime.GOOS == "windows" {
				_ = proc.Kill()
			} else {
				_ = proc.Signal(syscall.SIGTERM)
			}
		}
	}
	return config.UnregisterMount(target)
}
