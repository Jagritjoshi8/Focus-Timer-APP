#!/usr/bin/env node
// Activity tracker helper (Linux/GNOME, X11 and limited Wayland support).
// Every second it reads the focused window (app class + title) and the
// system idle time, and serves the latest sample on http://127.0.0.1:4001/sample.
// The timer page polls that endpoint to decide focused / away / idle.
//
// Run:  npm run tracker
// Needs: gdbus (GNOME); xprop is used for X11 window discovery.
// Nothing is sent anywhere else.

import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const PORT = Number(process.env.TRACKER_PORT || 4001);
const INTERVAL_MS = 1000;
const ALLOWED_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const EXTENSION_ORIGIN = /^chrome-extension:\/\//; // the browser tab reporter extension
let browserTab = null; // { url, title, t }: the active browser tab, reported by the extension

let latest = { ok: false, app: null, title: null, idleMs: 0, t: 0, error: "starting" };
const seen = new Map(); // app class -> last time it was in focus
let openApps = []; // app classes of every open window, refreshed every OPEN_REFRESH_MS
let openAt = 0;
const OPEN_REFRESH_MS = 5000;

const WAYLAND_PROCESS_APPS = {
  chrome: "google-chrome",
  chromium: "chromium",
  "chromium-browser": "chromium",
  brave: "brave-browser",
  "brave-browser": "brave-browser",
  firefox: "firefox",
  code: "code",
  "gnome-terminal-server": "gnome-terminal-server",
  nautilus: "org.gnome.nautilus",
  "org.gnome.nautilus": "org.gnome.nautilus",
  "gnome-text-editor": "gnome-text-editor",
  "gnome-control-center": "gnome-control-center",
  "soffice.bin": "soffice",
  spotify: "spotify",
  slack: "slack",
  discord: "discord",
  obsidian: "obsidian",
  thunderbird: "thunderbird",
  klavaro: "klavaro",
};

async function waylandRunningApps() {
  if (!process.env.WAYLAND_DISPLAY) return [];
  try {
    const { stdout } = await run("ps", ["-eo", "comm="], { timeout: 1500 });
    return [...new Set(stdout
      .split(/\r?\n/)
      .map((name) => WAYLAND_PROCESS_APPS[name.trim().toLowerCase()])
      .filter(Boolean))]
      .sort();
  } catch {
    return [];
  }
}

// Lists open-window app classes. Under Wayland, native windows are not exposed
// through X11's _NET_CLIENT_LIST, so merge in a process-name fallback.
async function refreshOpenApps() {
  let x11Classes = [];
  try {
    const list = await run("xprop", ["-root", "_NET_CLIENT_LIST"], { timeout: 1500 });
    const ids = [...list.stdout.matchAll(/0x[0-9a-fA-F]+/g)].map((m) => m[0]);
    x11Classes = await Promise.all(
      ids.map((id) =>
        run("xprop", ["-id", id, "WM_CLASS"], { timeout: 1500 })
          .then((r) => [...r.stdout.matchAll(/"([^"]*)"/g)].map((x) => x[1])[0])
          .catch(() => null)
      )
    );
  } catch {
    x11Classes = [];
  }
  const waylandClasses = await waylandRunningApps();
  openApps = [...new Set([
    ...x11Classes.filter(Boolean).map((c) => c.toLowerCase()),
    ...waylandClasses,
  ])].sort();
  openAt = Date.now();
}

// Returns the active window's app class (e.g. "klavaro") and title, or null.
async function activeWindow() {
  const root = await run("xprop", ["-root", "_NET_ACTIVE_WINDOW"], { timeout: 1500 });
  const m = root.stdout.match(/window id # (0x[0-9a-fA-F]+)/);
  if (!m || m[1] === "0x0") return null;
  const id = m[1];

  const [cls, name] = await Promise.all([
    run("xprop", ["-id", id, "WM_CLASS"], { timeout: 1500 }).then((r) => r.stdout).catch(() => ""),
    run("xprop", ["-id", id, "_NET_WM_NAME"], { timeout: 1500 }).then((r) => r.stdout).catch(() => ""),
  ]);

  // WM_CLASS(STRING) = "google-chrome", "Google-chrome"  -> first value, lowercased
  const classes = [...cls.matchAll(/"([^"]*)"/g)].map((x) => x[1]);
  const app = classes[0] ? classes[0].toLowerCase() : "unknown";

  // _NET_WM_NAME(UTF8_STRING) = "Some title"
  const t = name.match(/= "(.*)"\s*$/m);
  const title = t ? t[1] : "";

  return { app, title };
}

// GNOME exposes idle time (milliseconds since last keyboard/mouse input).
async function idleMs() {
  const { stdout } = await run(
    "gdbus",
    [
      "call", "--session",
      "--dest", "org.gnome.Mutter.IdleMonitor",
      "--object-path", "/org/gnome/Mutter/IdleMonitor/Core",
      "--method", "org.gnome.Mutter.IdleMonitor.GetIdletime",
    ],
    { timeout: 1500 }
  );
  const m = stdout.match(/uint64 (\d+)/);
  return m ? Number(m[1]) : 0;
}

async function poll() {
  const t = Date.now();
  try {
    if (t - openAt >= OPEN_REFRESH_MS) {
      await refreshOpenApps().catch(() => {});
    }
    const [win, idle] = await Promise.all([activeWindow(), idleMs()]);
    latest = {
      ok: true,
      app: win ? win.app : null,
      title: win ? win.title : null,
      idleMs: idle,
      t,
      error: null,
    };
    if (win && win.app !== "unknown") seen.set(win.app, t);
  } catch (err) {
    latest = { ok: false, app: null, title: null, idleMs: 0, t, error: err.message };
  }
}

poll();
setInterval(poll, INTERVAL_MS);

http
  .createServer((req, res) => {
    const origin = req.headers.origin || "";
    if (ALLOWED_ORIGIN.test(origin) || EXTENSION_ORIGIN.test(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      return res.end();
    }
    // The browser extension posts the active tab here whenever it changes (and every 30 s).
    if (req.method === "POST" && req.url === "/browser") {
      if (!EXTENSION_ORIGIN.test(origin)) {
        res.writeHead(403);
        return res.end();
      }
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 10000) req.destroy();
      });
      req.on("end", () => {
        try {
          const d = JSON.parse(body);
          browserTab = { url: String(d.url || ""), title: String(d.title || ""), t: Date.now() };
        } catch {
          // Ignore malformed reports.
        }
        res.writeHead(204);
        res.end();
      });
      return;
    }
    if (req.method === "GET" && req.url === "/sample") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ ...latest, seen: [...seen.keys()], open: openApps, browser: browserTab }));
    }
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end("activity tracker running. Try /sample\n");
    }
    res.writeHead(404);
    res.end();
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(`Activity tracker on http://127.0.0.1:${PORT}/sample (Ctrl+C to stop)`);
  });
