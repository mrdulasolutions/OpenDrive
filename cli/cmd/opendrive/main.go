package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/config"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/mcp"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/mount"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/tray"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Print(`opendrive — Open-source shared filesystem for humans & AI agents

Usage:
  opendrive bootstrap [--url URL] [--org NAME] [--workspace NAME] [--drive NAME]
  opendrive auth login --url URL --key KEY [--drive DRIVE]
  opendrive auth status
  opendrive logout

  opendrive drive list
  opendrive drive create <name> [--description DESC]

  opendrive folder create <path> [--drive D]
  opendrive folder list [--drive D]
  opendrive file list [--drive D] [--folder F] [--prefix P] [--trash]
  opendrive file read <doc-or-path> [--drive D] [--start-line N] [--line-count N] [--revision R] [--view text|markdown]
  opendrive file write <path> [--drive D] [--content TEXT | --from FILE] [--expected-revision R]
  opendrive file edit <doc-or-path> --old OLD --new NEW [--all] [--drive D] [--expected-revision R]
  opendrive file delete <doc-or-path> [--drive D]
  opendrive file restore <doc-or-path> [--drive D]
  opendrive file revisions <doc-or-path> [--drive D]

  opendrive glob <pattern> [--drive D] [--folder F]
  opendrive grep <pattern> [--drive D] [--glob G] [--literal] [--case-sensitive]
  opendrive search <query> [--drive D] [--folder PREFIX] [--limit N]
  opendrive orient [query] [--drive default] [--symbols SYM1,SYM2] [--limit N]
  opendrive find <fuzzy-query> [--drive default] [--limit N]
  opendrive outline <path-or-id> [--drive default]

  opendrive artifacts list
  opendrive artifacts create <name> [--description DESC] [--drive D]
  opendrive artifacts fork <repo-name> [--fork-name NAME] [--title TITLE] [--drive D]

  opendrive snapshot list [--drive D]
  opendrive snapshot create <name> [--description DESC] [--drive D]
  opendrive snapshot restore <snapshot-id> [--drive D]

  opendrive lease list [--drive D]
  opendrive lease acquire <path> [--intent TEXT] [--ttl SEC] [--drive D]
  opendrive lease release <path> [--drive D]

  opendrive keys list | create <name> [--role read|read_write|admin] | rotate <id> | revoke <id>
  opendrive lockdown --drive <drive> | --all [--save]
  opendrive sandbox-token list | create [--drive D] [--folder PREFIX] [--access read|read_write] [--ttl SEC] [--name NAME] | revoke <id>

  opendrive mount [drive] [--at DIR|O:] [--read-only] [--protocol auto|nfs|webdav] [--open] [--cache-size BYTES] [--no-os-mount] [--port N]
  opendrive mounts
  opendrive unmount <path> [--force]

  opendrive tray [--drive default] [--at MOUNTPOINT] [--port 47890] [--open]
  opendrive tray install-autostart [--drive default] [--at MOUNTPOINT]

  opendrive mcp    (Start stdio Model Context Protocol server)
`)
}

func mustClient() (*client.Client, *config.Config, error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, nil, err
	}
	return client.New(cfg.BaseURL, cfg.APIKey, cfg.DefaultDrive), cfg, nil
}

func printJSON(v any) {
	b, _ := json.MarshalIndent(v, "", "  ")
	fmt.Println(string(b))
}

func run(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		usage()
		return nil
	}
	ctx := context.Background()

	switch args[0] {
	case "bootstrap":
		fs := flag.NewFlagSet("bootstrap", flag.ContinueOnError)
		url := fs.String("url", "http://127.0.0.1:8787", "OpenDrive server URL")
		org := fs.String("org", "Default Organization", "Organization name")
		ws := fs.String("workspace", "Main Workspace", "Workspace name")
		drv := fs.String("drive", "Shared", "Default drive name")
		save := fs.Bool("save", true, "Save generated admin key to local config")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		api := client.New(*url, "", "default")
		res, err := api.Bootstrap(ctx, *org, *ws, *drv)
		if err != nil {
			return err
		}
		if *save {
			if keyMap, ok := res["api_key"].(map[string]any); ok {
				if secret, ok := keyMap["secret"].(string); ok {
					_ = config.Save(&config.Config{BaseURL: *url, APIKey: secret, DefaultDrive: "default"})
				}
			}
		}
		printJSON(res)
		return nil

	case "auth":
		if len(args) < 2 {
			return fmt.Errorf("expected 'auth login' or 'auth status'")
		}
		switch args[1] {
		case "login":
			fs := flag.NewFlagSet("auth login", flag.ContinueOnError)
			url := fs.String("url", "http://127.0.0.1:8787", "OpenDrive server URL")
			key := fs.String("key", "", "API key or sandbox token")
			drv := fs.String("drive", "default", "Default drive")
			if err := fs.Parse(args[2:]); err != nil {
				return err
			}
			if *key == "" {
				return fmt.Errorf("--key is required")
			}
			api := client.New(*url, *key, *drv)
			ws, err := api.Workspace(ctx)
			if err != nil {
				return err
			}
			if err := config.Save(&config.Config{BaseURL: *url, APIKey: *key, DefaultDrive: *drv}); err != nil {
				return err
			}
			printJSON(ws)
			return nil
		case "status":
			api, cfg, err := mustClient()
			if err != nil {
				return err
			}
			ws, err := api.Workspace(ctx)
			if err != nil {
				return err
			}
			ws["base_url"] = cfg.BaseURL
			printJSON(ws)
			return nil
		default:
			return fmt.Errorf("unknown auth subcommand: %s", args[1])
		}

	case "logout":
		mounts, _ := config.LoadMounts()
		for _, m := range mounts {
			_ = mount.Unmount(m.MountPath, false)
		}
		if err := config.Clear(); err != nil {
			return err
		}
		fmt.Println("Logged out and unmounted active OpenDrive mounts.")
		return nil

	case "drive":
		if len(args) < 2 {
			return fmt.Errorf("expected 'drive list' or 'drive create'")
		}
		api, _, err := mustClient()
		if err != nil {
			return err
		}
		switch args[1] {
		case "list":
			drives, err := api.ListDrives(ctx)
			if err != nil {
				return err
			}
			printJSON(drives)
			return nil
		case "create":
			if len(args) < 3 {
				return fmt.Errorf("drive name required")
			}
			fs := flag.NewFlagSet("drive create", flag.ContinueOnError)
			desc := fs.String("description", "", "Drive description")
			if err := fs.Parse(args[3:]); err != nil {
				return err
			}
			d, err := api.CreateDrive(ctx, args[2], *desc)
			if err != nil {
				return err
			}
			printJSON(d)
			return nil
		default:
			return fmt.Errorf("unknown drive subcommand: %s", args[1])
		}

	case "folder":
		if len(args) < 2 || (args[1] != "list" && args[1] != "create") {
			return fmt.Errorf("expected 'folder list' or 'folder create <path>'")
		}
		api, _, err := mustClient()
		if err != nil {
			return err
		}
		fs := flag.NewFlagSet("folder", flag.ContinueOnError)
		drive := fs.String("drive", "", "Drive ID")
		if args[1] == "create" {
			if len(args) < 3 {
				return fmt.Errorf("folder path required")
			}
			if err := fs.Parse(args[3:]); err != nil {
				return err
			}
			return api.CreateFolder(ctx, *drive, args[2])
		}
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		files, folders, err := api.ListTree(ctx, *drive, false)
		if err != nil {
			return err
		}
		names := map[string]bool{}
		for _, folder := range folders {
			names[folder.Path] = true
		}
		for _, file := range files {
			for i, ch := range file.Path {
				if ch == '/' {
					names[file.Path[:i]] = true
				}
			}
		}
		paths := make([]string, 0, len(names))
		for name := range names {
			paths = append(paths, name)
		}
		sort.Strings(paths)
		printJSON(paths)
		return nil

	case "file":
		return runFileCommand(ctx, args[1:])

	case "glob":
		if len(args) < 2 {
			return fmt.Errorf("glob pattern required")
		}
		fs := flag.NewFlagSet("glob", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID or slug")
		folder := fs.String("folder", "", "Folder ID")
		limit := fs.Int("limit", 200, "Max results")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		api, _, err := mustClient()
		if err != nil {
			return err
		}
		page, err := api.Glob(ctx, *drv, args[1], *folder, *limit)
		if err != nil {
			return err
		}
		for _, f := range page.Files {
			fmt.Printf("%s\tr%d\t%dB\t%s\n", f.Path, f.Revision, f.SizeBytes, f.DocumentID)
		}
		return nil

	case "grep":
		if len(args) < 2 {
			return fmt.Errorf("grep pattern required")
		}
		fs := flag.NewFlagSet("grep", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID or slug")
		globPat := fs.String("glob", "", "Optional glob filter")
		literal := fs.Bool("literal", false, "Disable regex mode")
		caseSens := fs.Bool("case-sensitive", false, "Case-sensitive search")
		limit := fs.Int("limit", 100, "Max matches")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		api, _, err := mustClient()
		if err != nil {
			return err
		}
		res, err := api.Grep(ctx, *drv, args[1], *globPat, !*literal, *caseSens, *limit)
		if err != nil {
			return err
		}
		for _, m := range res.Matches {
			fmt.Printf("%s:%d:%s\n", m.Path, m.LineNumber, m.Line)
		}
		return nil

	case "search":
		return runSearchCommand(ctx, args[1:])

	case "orient":
		return runOrientCommand(ctx, args[1:])

	case "find":
		return runFindCommand(ctx, args[1:])

	case "outline":
		return runOutlineCommand(ctx, args[1:])

	case "artifacts":
		return runArtifactsCommand(ctx, args[1:])

	case "snapshot":
		return runSnapshotCommand(ctx, args[1:])

	case "lease":
		return runLeaseCommand(ctx, args[1:])

	case "tray":
		return runTrayCommand(ctx, args[1:])

	case "keys":
		return runKeysCommand(ctx, args[1:])

	case "lockdown":
		return runLockdownCommand(ctx, args[1:])

	case "sandbox-token":
		return runSandboxTokenCommand(ctx, args[1:])

	case "mount":
		return runMountCommand(ctx, args[1:])

	case "mounts":
		mounts, err := config.LoadMounts()
		if err != nil {
			return err
		}
		printJSON(mounts)
		return nil

	case "unmount":
		if len(args) < 2 {
			return fmt.Errorf("mount path required")
		}
		fs := flag.NewFlagSet("unmount", flag.ContinueOnError)
		force := fs.Bool("force", false, "Force unmount even if busy")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		if err := mount.Unmount(args[1], *force); err != nil {
			return err
		}
		fmt.Printf("Unmounted %s\n", args[1])
		return nil

	case "mcp":
		api, _, err := mustClient()
		if err != nil {
			return err
		}
		return mcp.ServeStdio(ctx, api, os.Stdin, os.Stdout)

	default:
		usage()
		return fmt.Errorf("unknown command: %s", args[0])
	}
}

func runFileCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("file subcommand required (list|read|write|edit|delete|restore|revisions)")
	}
	api, _, err := mustClient()
	if err != nil {
		return err
	}

	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("file list", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID")
		folder := fs.String("folder", "", "Folder ID")
		prefix := fs.String("prefix", "", "Path prefix")
		trash := fs.Bool("trash", false, "Include soft-deleted files")
		limit := fs.Int("limit", 200, "Max results")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		page, err := api.ListFiles(ctx, *drv, *folder, *prefix, *trash, *limit)
		if err != nil {
			return err
		}
		for _, f := range page.Files {
			status := ""
			if f.DeletedAt != nil {
				status = " [TRASH]"
			}
			fmt.Printf("%s\tr%d\t%dB\t%s%s\n", f.Path, f.Revision, f.SizeBytes, f.DocumentID, status)
		}
		return nil

	case "read":
		if len(args) < 2 {
			return fmt.Errorf("document ID or path required")
		}
		fs := flag.NewFlagSet("file read", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID")
		startLine := fs.Int("start-line", 1, "1-based start line")
		lineCount := fs.Int("line-count", 0, "Number of lines")
		rev := fs.Int("revision", 0, "Specific revision")
		view := fs.String("view", "text", "View format: text or markdown")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		if strings.EqualFold(*view, "markdown") {
			res, err := api.ReadMarkdown(ctx, *drv, args[1])
			if err != nil {
				return err
			}
			if md, ok := res["markdown"].(string); ok {
				fmt.Println(md)
				return nil
			}
			printJSON(res)
			return nil
		}
		res, err := api.ReadLines(ctx, *drv, args[1], *startLine, *lineCount, *rev)
		if err != nil {
			return err
		}
		fmt.Println(res.Text)
		return nil

	case "write":
		if len(args) < 2 {
			return fmt.Errorf("target path required")
		}
		fs := flag.NewFlagSet("file write", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID")
		content := fs.String("content", "", "Text content")
		from := fs.String("from", "", "Read bytes from local file (or '-' for stdin)")
		expRev := fs.Int("expected-revision", 0, "Expected revision for optimistic concurrency")
		summary := fs.String("summary", "cli write", "Revision summary")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		if *from != "" {
			if *from != "-" {
				if info, serr := os.Stat(*from); serr == nil && info.Size() > 12*1024*1024 {
					f, ferr := os.Open(*from)
					if ferr != nil {
						return ferr
					}
					defer f.Close()
					res, err := api.UploadReaderMultipart(ctx, *drv, args[1], f, *expRev)
					if err != nil {
						return err
					}
					printJSON(res)
					return nil
				}
			}
			var raw []byte
			var rerr error
			if *from == "-" {
				raw, rerr = io.ReadAll(os.Stdin)
			} else {
				raw, rerr = os.ReadFile(*from)
			}
			if rerr != nil {
				return rerr
			}
			res, err := api.WriteBytes(ctx, *drv, args[1], raw, *expRev)
			if err != nil {
				return err
			}
			printJSON(res)
			return nil
		}
		res, err := api.WriteText(ctx, *drv, args[1], *content, *expRev, *summary)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "edit":
		if len(args) < 2 {
			return fmt.Errorf("document ID or path required")
		}
		fs := flag.NewFlagSet("file edit", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID")
		oldText := fs.String("old", "", "Exact text to replace")
		newText := fs.String("new", "", "Replacement text")
		replaceAll := fs.Bool("all", false, "Replace all occurrences")
		expRev := fs.Int("expected-revision", 0, "Expected revision")
		summary := fs.String("summary", "cli edit", "Revision summary")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		res, err := api.EditText(ctx, *drv, args[1], *oldText, *newText, *replaceAll, *expRev, *summary)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "delete":
		if len(args) < 2 {
			return fmt.Errorf("document ID or path required")
		}
		fs := flag.NewFlagSet("file delete", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		res, err := api.DeleteFile(ctx, *drv, args[1])
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "restore":
		if len(args) < 2 {
			return fmt.Errorf("document ID or path required")
		}
		fs := flag.NewFlagSet("file restore", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		res, err := api.RestoreFile(ctx, *drv, args[1])
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "revisions":
		if len(args) < 2 {
			return fmt.Errorf("document ID or path required")
		}
		fs := flag.NewFlagSet("file revisions", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		revs, err := api.ListRevisions(ctx, *drv, args[1])
		if err != nil {
			return err
		}
		printJSON(revs)
		return nil

	default:
		return fmt.Errorf("unknown file subcommand: %s", args[0])
	}
}

func runKeysCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("expected 'keys list', 'keys create <name>', or 'keys revoke <id>'")
	}
	api, _, err := mustClient()
	if err != nil {
		return err
	}
	switch args[0] {
	case "list":
		res, err := api.ListKeys(ctx)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil
	case "create":
		if len(args) < 2 {
			return fmt.Errorf("key name required")
		}
		fs := flag.NewFlagSet("keys create", flag.ContinueOnError)
		role := fs.String("role", "read_write", "Role: read|read_write|admin")
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		res, err := api.CreateKey(ctx, args[1], *role)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil
	case "rotate":
		if len(args) < 2 {
			return fmt.Errorf("key ID required")
		}
		res, err := api.RotateKey(ctx, args[1])
		if err != nil {
			return err
		}
		printJSON(res)
		return nil
	case "revoke":
		if len(args) < 2 {
			return fmt.Errorf("key ID required")
		}
		res, err := api.RevokeKey(ctx, args[1])
		if err != nil {
			return err
		}
		printJSON(res)
		return nil
	default:
		return fmt.Errorf("unknown keys subcommand: %s", args[0])
	}
}

func runLockdownCommand(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("lockdown", flag.ContinueOnError)
	drive := fs.String("drive", "", "Revoke all active sandbox tokens on this drive")
	all := fs.Bool("all", false, "Emergency workspace lockdown: revoke ALL keys & sandbox tokens and mint a fresh admin key")
	save := fs.Bool("save", true, "Save newly minted admin key to local config when using --all")
	if err := fs.Parse(args); err != nil {
		return err
	}
	api, cfg, err := mustClient()
	if err != nil {
		return err
	}
	if *all {
		res, err := api.LockdownWorkspace(ctx)
		if err != nil {
			return err
		}
		if *save {
			if k, ok := res["new_admin_key"].(map[string]any); ok {
				if secret, ok := k["secret"].(string); ok {
					cfg.APIKey = secret
					_ = config.Save(cfg)
				}
			}
		}
		printJSON(res)
		return nil
	}
	if *drive != "" {
		res, err := api.LockdownDrive(ctx, *drive)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil
	}
	return fmt.Errorf("specify --drive <drive> or --all")
}

func runSandboxTokenCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("expected 'sandbox-token list', 'create', or 'revoke'")
	}
	api, _, err := mustClient()
	if err != nil {
		return err
	}
	switch args[0] {
	case "list":
		res, err := api.ListSandboxTokens(ctx)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil
	case "create":
		fs := flag.NewFlagSet("sandbox-token create", flag.ContinueOnError)
		drv := fs.String("drive", "default", "Drive ID or slug")
		folder := fs.String("folder", "", "Optional folder prefix scope")
		name := fs.String("name", "sandbox", "Token name")
		access := fs.String("access", "read", "Access: read|read_write")
		ttl := fs.Int("ttl", 3600, "TTL seconds (300..43200)")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		res, err := api.CreateSandboxToken(ctx, *drv, *folder, *name, *access, *ttl)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil
	case "revoke":
		if len(args) < 2 {
			return fmt.Errorf("sandbox token ID required")
		}
		res, err := api.RevokeSandboxToken(ctx, args[1])
		if err != nil {
			return err
		}
		printJSON(res)
		return nil
	default:
		return fmt.Errorf("unknown sandbox-token subcommand: %s", args[0])
	}
}

func runMountCommand(ctx context.Context, args []string) error {
	driveArg := "default"
	flagArgs := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		driveArg = args[0]
		flagArgs = args[1:]
	}

	fs := flag.NewFlagSet("mount", flag.ContinueOnError)
	at := fs.String("at", "", "Target folder (macOS/Linux) or drive letter like O: (Windows)")
	readOnly := fs.Bool("read-only", false, "Mount read-only")
	cacheSize := fs.String("cache-size", "10737418240", "Local cache size in bytes (default 10 GiB)")
	protocol := fs.String("protocol", "auto", "Mount protocol: auto (webdav on Windows, nfs on macOS/Linux), nfs, or webdav")
	noOSMount := fs.Bool("no-os-mount", false, "Start loopback server without invoking OS mount")
	openFinder := fs.Bool("open", false, "Reveal mounted drive in macOS Finder or Windows File Explorer")
	port := fs.Int("port", 0, "Loopback TCP port (0 = ephemeral)")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}

	mountPath := *at
	if mountPath == "" && filepath.Separator != '\\' {
		base, err := config.DefaultMountBaseDir()
		if err != nil {
			return err
		}
		mountPath = filepath.Join(base, driveArg)
	}
	if strings.HasPrefix(mountPath, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			mountPath = filepath.Join(home, mountPath[2:])
		}
	}

	cacheBytes, err := strconv.ParseInt(*cacheSize, 10, 64)
	if err != nil {
		return fmt.Errorf("invalid --cache-size: %w", err)
	}

	api, _, err := mustClient()
	if err != nil {
		return err
	}

	return mount.Run(ctx, api, mount.Options{
		DriveID:      driveArg,
		MountPath:    mountPath,
		ReadOnly:     *readOnly,
		CacheBytes:   cacheBytes,
		Port:         *port,
		NoOSMount:    *noOSMount,
		OpenInFinder: *openFinder,
		Protocol:     *protocol,
	})
}

func expandHome(p string) string {
	if strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func runSearchCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("search query required")
	}
	fs := flag.NewFlagSet("search", flag.ContinueOnError)
	drv := fs.String("drive", "default", "Drive ID or slug")
	folder := fs.String("folder", "", "Optional folder prefix")
	limit := fs.Int("limit", 15, "Max search hits")

	var query string
	if !strings.HasPrefix(args[0], "-") {
		query = args[0]
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
	} else {
		if err := fs.Parse(args); err != nil {
			return err
		}
		query = strings.TrimSpace(strings.Join(fs.Args(), " "))
	}
	if query == "" {
		return fmt.Errorf("search query required")
	}

	api, _, err := mustClient()
	if err != nil {
		return err
	}
	res, err := api.SemanticSearch(ctx, *drv, query, *folder, *limit)
	if err != nil {
		return err
	}
	printJSON(res)
	return nil
}

func runSnapshotCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("expected 'snapshot list', 'snapshot create <name>', or 'snapshot restore <id>'")
	}
	api, _, err := mustClient()
	if err != nil {
		return err
	}

	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("snapshot list", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID or slug")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		res, err := api.ListSnapshots(ctx, *drv)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "create":
		fs := flag.NewFlagSet("snapshot create", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID or slug")
		desc := fs.String("description", "", "Snapshot description")
		nameFlag := fs.String("name", "", "Snapshot name")
		var name string
		rest := args[1:]
		if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
			name = rest[0]
			rest = rest[1:]
		}
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if name == "" {
			if *nameFlag != "" {
				name = *nameFlag
			} else if fs.NArg() > 0 {
				name = fs.Arg(0)
			}
		}
		if name == "" {
			return fmt.Errorf("snapshot name required")
		}
		res, err := api.CreateSnapshot(ctx, *drv, name, *desc)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "restore":
		fs := flag.NewFlagSet("snapshot restore", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID or slug")
		var snapID string
		rest := args[1:]
		if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
			snapID = rest[0]
			rest = rest[1:]
		}
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if snapID == "" && fs.NArg() > 0 {
			snapID = fs.Arg(0)
		}
		if snapID == "" {
			return fmt.Errorf("snapshot ID required")
		}
		res, err := api.RestoreSnapshot(ctx, *drv, snapID)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	default:
		return fmt.Errorf("unknown snapshot subcommand: %s", args[0])
	}
}

func runLeaseCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("expected 'lease list', 'lease acquire <path>', or 'lease release <path>'")
	}
	api, _, err := mustClient()
	if err != nil {
		return err
	}

	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("lease list", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID or slug")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		res, err := api.ListLeases(ctx, *drv)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "acquire":
		fs := flag.NewFlagSet("lease acquire", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID or slug")
		intent := fs.String("intent", "", "Reason or intent for holding the lease")
		ttl := fs.Int("ttl", 300, "Lease TTL in seconds")
		var filePath string
		rest := args[1:]
		if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
			filePath = rest[0]
			rest = rest[1:]
		}
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if filePath == "" && fs.NArg() > 0 {
			filePath = fs.Arg(0)
		}
		if filePath == "" {
			return fmt.Errorf("file path required")
		}
		res, err := api.AcquireLease(ctx, *drv, filePath, *intent, *ttl)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "release":
		fs := flag.NewFlagSet("lease release", flag.ContinueOnError)
		drv := fs.String("drive", "", "Drive ID or slug")
		var filePath string
		rest := args[1:]
		if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
			filePath = rest[0]
			rest = rest[1:]
		}
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if filePath == "" && fs.NArg() > 0 {
			filePath = fs.Arg(0)
		}
		if filePath == "" {
			return fmt.Errorf("file path required")
		}
		res, err := api.ReleaseLease(ctx, *drv, filePath)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	default:
		return fmt.Errorf("unknown lease subcommand: %s", args[0])
	}
}

func runTrayCommand(ctx context.Context, args []string) error {
	if len(args) > 0 && args[0] == "install-autostart" {
		fs := flag.NewFlagSet("tray install-autostart", flag.ContinueOnError)
		drv := fs.String("drive", "default", "Drive ID or slug")
		at := fs.String("at", "", "Mount path")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		mountPath := expandHome(*at)
		if mountPath == "" {
			mountPath = tray.DefaultMountPath(*drv)
		}
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		installedPath, err := tray.InstallAutostart(exe, *drv, mountPath)
		if err != nil {
			return err
		}
		printJSON(map[string]any{
			"installed":  true,
			"path":       installedPath,
			"binary":     exe,
			"drive":      *drv,
			"mount_path": mountPath,
		})
		return nil
	}

	fs := flag.NewFlagSet("tray", flag.ContinueOnError)
	drv := fs.String("drive", "default", "Drive ID or slug")
	at := fs.String("at", "", "Mount path")
	port := fs.Int("port", tray.DefaultCompanionPort, "Loopback port for companion popover")
	openUI := fs.Bool("open", false, "Open companion dashboard in default browser")
	if err := fs.Parse(args); err != nil {
		return err
	}

	mountPath := expandHome(*at)
	if mountPath == "" {
		mountPath = tray.DefaultMountPath(*drv)
	}

	api, _, err := mustClient()
	if err != nil {
		return err
	}
	queue, err := tray.NewOfflineQueue("")
	if err != nil {
		return err
	}

	srv := tray.NewCompanionServer(api, queue, tray.CompanionOptions{
		DriveID:       *drv,
		MountPath:     mountPath,
		Port:          *port,
		OpenDashboard: *openUI,
	})
	return srv.Run(ctx)
}

func runOrientCommand(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("orient", flag.ContinueOnError)
	drv := fs.String("drive", "default", "Drive ID or slug")
	symbolsCSV := fs.String("symbols", "", "Comma-separated symbol names to highlight")
	limit := fs.Int("limit", 0, "Max results")

	var query string
	rest := args
	if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
		query = rest[0]
		rest = rest[1:]
	}
	if err := fs.Parse(rest); err != nil {
		return err
	}
	if query == "" && fs.NArg() > 0 {
		query = strings.TrimSpace(strings.Join(fs.Args(), " "))
	}

	var symbols []string
	if *symbolsCSV != "" {
		for _, s := range strings.Split(*symbolsCSV, ",") {
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				symbols = append(symbols, trimmed)
			}
		}
	}

	api, _, err := mustClient()
	if err != nil {
		return err
	}
	res, err := api.Orient(ctx, *drv, query, symbols, *limit)
	if err != nil {
		return err
	}
	printJSON(res)
	return nil
}

func runFindCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("fuzzy query required")
	}
	fs := flag.NewFlagSet("find", flag.ContinueOnError)
	drv := fs.String("drive", "default", "Drive ID or slug")
	limit := fs.Int("limit", 0, "Max results")

	var query string
	rest := args
	if !strings.HasPrefix(rest[0], "-") {
		query = rest[0]
		rest = rest[1:]
	}
	if err := fs.Parse(rest); err != nil {
		return err
	}
	if query == "" && fs.NArg() > 0 {
		query = strings.TrimSpace(strings.Join(fs.Args(), " "))
	}
	if query == "" {
		return fmt.Errorf("fuzzy query required")
	}

	api, _, err := mustClient()
	if err != nil {
		return err
	}
	res, err := api.FindFiles(ctx, *drv, query, *limit)
	if err != nil {
		return err
	}
	printJSON(res)
	return nil
}

func runOutlineCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("document ID or path required")
	}
	fs := flag.NewFlagSet("outline", flag.ContinueOnError)
	drv := fs.String("drive", "default", "Drive ID or slug")

	var target string
	rest := args
	if !strings.HasPrefix(rest[0], "-") {
		target = rest[0]
		rest = rest[1:]
	}
	if err := fs.Parse(rest); err != nil {
		return err
	}
	if target == "" && fs.NArg() > 0 {
		target = fs.Arg(0)
	}
	if target == "" {
		return fmt.Errorf("document ID or path required")
	}

	api, _, err := mustClient()
	if err != nil {
		return err
	}
	res, err := api.Outline(ctx, *drv, target)
	if err != nil {
		return err
	}
	printJSON(res)
	return nil
}

func runArtifactsCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("expected 'artifacts list', 'artifacts create <name>', or 'artifacts fork <repo>'")
	}
	api, _, err := mustClient()
	if err != nil {
		return err
	}

	switch args[0] {
	case "list":
		res, err := api.ListArtifactRepos(ctx)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "create":
		fs := flag.NewFlagSet("artifacts create", flag.ContinueOnError)
		desc := fs.String("description", "", "Repository description")
		drv := fs.String("drive", "", "Optional linked drive ID")
		nameFlag := fs.String("name", "", "Repository name")

		var name string
		rest := args[1:]
		if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
			name = rest[0]
			rest = rest[1:]
		}
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if name == "" {
			if *nameFlag != "" {
				name = *nameFlag
			} else if fs.NArg() > 0 {
				name = fs.Arg(0)
			}
		}
		if name == "" {
			return fmt.Errorf("artifact repo name required")
		}
		res, err := api.CreateArtifactRepo(ctx, name, *desc, *drv)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	case "fork":
		fs := flag.NewFlagSet("artifacts fork", flag.ContinueOnError)
		forkNameFlag := fs.String("fork-name", "", "New fork repository name")
		title := fs.String("title", "", "Fork title or purpose")
		drv := fs.String("drive", "", "Optional linked drive ID")

		var repoName string
		rest := args[1:]
		if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
			repoName = rest[0]
			rest = rest[1:]
		}
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if repoName == "" && fs.NArg() > 0 {
			repoName = fs.Arg(0)
		}
		if repoName == "" {
			return fmt.Errorf("source artifact repo name required")
		}
		forkName := *forkNameFlag
		if forkName == "" && fs.NArg() > 1 {
			forkName = fs.Arg(1)
		}
		res, err := api.ForkArtifactRepo(ctx, repoName, forkName, *title, *drv)
		if err != nil {
			return err
		}
		printJSON(res)
		return nil

	default:
		return fmt.Errorf("unknown artifacts subcommand: %s", args[0])
	}
}
