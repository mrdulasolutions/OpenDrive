//go:build darwin && cgo

package main

import (
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMountLink(t *testing.T) {
	ticket := strings.Repeat("a", 72)
	link := "opendrive://mount?server=" + url.QueryEscape("https://drive.example.org") + "&ticket=" + ticket
	origin, received, err := parseLink(link)
	if err != nil || origin != "https://drive.example.org" || received != ticket {
		t.Fatal(err)
	}
	for _, bad := range []string{
		link + "&at=~/Downloads", link + "&ticket=" + ticket, link + "#fragment",
		strings.Replace(link, "https", "http", 1), strings.Replace(link, "mount", "unmount", 1),
		strings.Replace(link, "drive.example.org", "user@drive.example.org", 1),
		strings.Replace(link, "drive.example.org", "example.org%2Fother", 1),
		strings.Replace(link, ticket, "od_key_not-a-ticket", 1),
	} {
		if _, _, err := parseLink(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestValidateTarget(t *testing.T) {
	root := t.TempDir()
	target, err := targetPath(root, "Team Drive")
	if err != nil || target != filepath.Join(root, "Team-Drive") {
		t.Fatal(target, err)
	}
	if err := os.Symlink(t.TempDir(), filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"link", "", "..", "../other", ".hidden", "a/b", "a:b", "a\\b"} {
		if _, err := targetPath(root, name); err == nil {
			t.Errorf("accepted %q", name)
		}
	}
}
