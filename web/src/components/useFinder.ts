import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenDriveApi } from "../api";

export const macDownload = "https://github.com/mrdulasolutions/OpenDrive/releases/latest/download/OpenDrive-Mac.zip";
export const isMac = /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints < 2;

type Launch = {
  drive: string;
  readOnly: boolean;
  stage: "waiting" | "install" | "opening" | "done" | "error";
  message: string;
};

export function useFinder(api: OpenDriveApi) {
  const [launch, setLaunch] = useState<Launch>();
  const pending = useRef<AbortController | null>(null);
  const retry = useRef<{ url: string; until: number } | null>(null);
  const reset = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    retry.current = null;
    setLaunch(undefined);
  }, []);
  useEffect(() => {
    reset();
    return () => pending.current?.abort();
  }, [api, reset]);

  const open = async (drive: string, readOnly: boolean, remember = false) => {
    // Some browsers require a direct user gesture to open an app. On retry
    // reuse the pending link synchronously and leave its status poll running.
    if (launch?.stage === "install" && launch.drive === drive && launch.readOnly === readOnly &&
        retry.current && performance.now() < retry.current.until) {
      try {
        window.location.assign(retry.current.url);
        return;
      } catch {
        reset();
        setLaunch({ drive, readOnly, stage: "error", message: "Allow this site to open OpenDrive and try again." });
        return;
      }
    }
    reset();
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    const show = (stage: Launch["stage"], message: string) => {
      if (!signal.aborted) setLaunch({ drive, readOnly, stage, message });
    };
    if (location.protocol !== "https:") {
      show("error", "Open the HTTPS version of your workspace to connect Finder.");
      return;
    }
    show("waiting", "Allow your browser to open OpenDrive if asked.");
    try {
      const until = performance.now() + 110_000;
      const { id, ticket, remember: approved } = await api.requestFinder(drive, readOnly, signal, remember);
      if (remember && !approved) throw new Error("Update your OpenDrive server to reconnect at login.");
      if (signal.aborted) return;
      if (!id || !ticket) throw new Error("Update your OpenDrive server to connect Finder.");
      const params = new URLSearchParams({ server: location.origin, ticket });
      const url = "opendrive://mount?" + params.toString();
      retry.current = { url, until };
      window.location.assign(url);

      // The browser cannot tell whether a native app is installed. Only
      // report success once the app confirms the OS mount and Finder open.
      for (let attempt = 0; attempt < 30; attempt++) {
        await new Promise((resolve) => window.setTimeout(resolve, attempt < 5 ? 1000 : 2500));
        if (signal.aborted) return;
        const { state } = await api.finderStatus(id, signal);
        if (signal.aborted) return;
        if (state === "saved") {
          show("done", "Saved on this Mac. Your drive will reconnect when you log in. Use the OpenDrive menu to manage it.");
          return;
        }
        if (remember && ["mounted", "opened", "connected"].includes(state)) {
          show("error", "Connected, but this request didn’t save a new login. Check the OpenDrive menu. If the drive isn’t saved, update to Mac 1.2 or later, eject it and try again.");
          return;
        }
        if (state === "mounted" || state === "opened") {
          show("done", "Opened in Finder. Use the eject button under Locations to disconnect.");
          return;
        }
        if (state === "connected") {
          show("done", "Drive connected. Open it under Locations in Finder.");
          return;
        }
        if (state === "busy") {
          show("error", "The mount location is in use. Eject the existing drive before changing access, or move any local files first.");
          return;
        }
        if (state === "failed") {
          show("error", "OpenDrive couldn’t connect. Check the message on your Mac and try again.");
          return;
        }
        if (state === "opening") {
          retry.current = null;
          show("opening", "Connecting your drive…");
        }
        else if (attempt >= 3) show("install", "If Finder didn’t open, download and open the Mac app once, then try again.");
      }
      show("error", "The app hasn’t confirmed the connection. Check Finder or try again.");
    } catch (err) {
      show("error", err instanceof Error ? err.message : "Couldn't connect to Finder. Try again.");
    } finally {
      if (!signal.aborted) retry.current = null;
    }
  };
  return { launch, open, reset };
}
