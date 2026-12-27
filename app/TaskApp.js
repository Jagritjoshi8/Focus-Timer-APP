"use client";

import { useEffect, useRef, useState } from "react";
import { notify, requestPermission, permissionState } from "../lib/notify";

const KEY = "task-reminder-v2";
const OLD_KEY = "task-reminder-v1"; // read once to carry over upcoming tasks
const THEME_KEY = "focus-timer-theme"; // also read by the inline script in layout.js
const TRACKER_URL = "http://127.0.0.1:4001/sample"; // activity tracker helper (npm run tracker)
const TRACKER_STALE_MS = 5000; // ignore helper samples older than this
const IDLE_MS = 2 * 60 * 1000; // no keyboard/mouse for 2 min => idle
const AWAY_NUDGE_MS = 2 * 60 * 1000; // away from the task for 2 min => drift alert (once per away spell)
const OVER_REPEAT_MS = 2 * 60 * 1000; // while overtime, re-alert every 2 min
const REGISTER_MAX = 300; // activity register entries kept per task
const ZERO_STATS = {
  focusedMs: 0,
  awayMs: 0,
  idleMs: 0,
  breakMs: 0,
  distractions: 0,
  apps: {},
  pages: {},
  offPages: {}, // browser pages visited while away from the task's page
  register: [],
};
const DEFAULT = {
  tasks: [], // upcoming: { id, title, description, minutes, app }
  session: null, // the running task (see newSession)
  finished: [], // records of completed / discarded tasks
  log: [],
};

const SEG_LABEL = {
  green: "Focused",
  red: "Break",
  gray: "Away/idle (not extended yet)",
  blue: "Extended away/idle",
};

// Video-player style icons for the dashboard controls.
const ICON = {
  prev: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="5" y="5" width="2.5" height="14" />
      <path d="M19 5v14L8.5 12z" />
    </svg>
  ),
  play: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7 5v14l12-7z" />
    </svg>
  ),
  pause: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="6" y="5" width="4" height="14" />
      <rect x="14" y="5" width="4" height="14" />
    </svg>
  ),
  next: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="16.5" y="5" width="2.5" height="14" />
      <path d="M5 5v14l10.5-7z" />
    </svg>
  ),
};

const uid = () => Math.random().toString(36).slice(2, 9);
const pad = (n) => String(n).padStart(2, "0");

function fmt(ms) {
  const neg = ms < 0;
  const s = Math.floor(Math.abs(ms) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const core = h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  return (neg ? "+" : "") + core;
}

// "20 min" style label for a duration
function minLabel(ms) {
  return `${Math.round(ms / 60000)} min`;
}

// 4:20 PM style clock time
function clockTime(t) {
  return new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

// Local calendar day of a timestamp, e.g. 2025-01-31
function dayKey(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function todayKey() {
  return dayKey(Date.now());
}

// Time spent working on the session so far (breaks excluded).
function workElapsed(s, t) {
  return s.elapsedMs + (s.runningSince != null ? t - s.runningSince : 0);
}

// Milliseconds left on the (possibly extended) target.
function remainingOf(s, t) {
  return s.minutes * 60000 + s.extMs - workElapsed(s, t);
}

function newSession(task, t) {
  return {
    id: task.id,
    title: task.title,
    description: task.description || null,
    minutes: task.minutes,
    app: task.app,
    page: task.page || null, // page key the task must be on (optional)
    pageUrl: task.pageUrl || null,
    startedAt: t,
    extMs: 0, // total time added by Extend
    lostCreditedMs: 0, // away/idle time already added by Extend
    elapsedMs: 0,
    runningSince: t,
    breakSince: null,
    tentatives: [], // estimated finish times, one per Break resume or Extend
    segments: [], // timeline of the bar, in order: { type: green|red|gray|blue, ms }
    stats: ZERO_STATS,
  };
}

// Appends time to the timeline, merging with the last segment when the type matches.
function addSegment(segs, type, ms) {
  if (ms <= 0) return segs;
  const last = segs[segs.length - 1];
  if (last && last.type === type) return [...segs.slice(0, -1), { type, ms: last.ms + ms }];
  return [...segs, { type, ms }];
}

// Extend turns the not-yet-extended (gray) away/idle time into blue.
function creditSegments(segs) {
  return segs.reduce((out, sg) => addSegment(out, sg.type === "gray" ? "blue" : sg.type, sg.ms), []);
}

function freshFocus(t) {
  return {
    lastActivity: t,
    lastTick: t,
    awaySince: null,
    awayNudged: false,
    idleAlerted: false,
    alerted: new Set(),
  };
}

// Share of tracked (non-break) time that was focused. null when nothing is tracked yet.
function focusScore(st) {
  const total = st.focusedMs + st.awayMs + st.idleMs;
  return total ? Math.round((100 * st.focusedMs) / total) : null;
}

function pctText(v) {
  return v === null ? "—" : `${v}%`;
}

// Friendly names for known apps. The stored value is the technical class name.
const APP_NAMES = {
  "com.microsoft.vscode": "VS Code",
  code: "VS Code",
  "google-chrome": "Chrome",
  "brave-browser": "Brave",
  firefox: "Firefox",
  klavaro: "Klavaro",
  "org.gnome.nautilus": "Files",
  "gnome-control-center": "Settings",
  "gnome-terminal-server": "Terminal",
  "gnome-text-editor": "Text Editor",
  navigator: "Firefox", // Firefox reports its window class as "Navigator"
  vlc: "VLC",
};

// System windows that aren't useful to track; hidden from the dropdown.
const HIDDEN_APPS = ["gjs", "unknown"];

// Only browser windows are recorded in the activity register (window title = page title).
const BROWSER_APPS = ["google-chrome", "chromium", "brave-browser", "firefox", "navigator"];
const TAB_STALE_MS = 2 * 60 * 1000; // the browser extension reports every 30 s; older tab info is ignored

// Identifies a page so a task can match its tab. YouTube videos match by video id.
function pageKey(input) {
  const v = (input || "").trim();
  if (!v) return null;
  try {
    const u = new URL(v.includes("://") ? v : `https://${v}`);
    const host = u.hostname.replace(/^www\./, "").replace(/^m\./, "");
    if (host === "youtube.com" || host === "youtu.be") {
      const id = host === "youtu.be" ? u.pathname.slice(1) : u.searchParams.get("v");
      if (id) return `youtube:${id}`;
    }
    return `${host}${u.pathname}`;
  } catch {
    return v.toLowerCase();
  }
}


// Label for an app class: known name, or a tidied-up version of the class.
function appLabel(cls) {
  if (!cls) return "";
  if (APP_NAMES[cls]) return APP_NAMES[cls];
  return cls
    .split(/[.\-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

// Turns what the user typed (friendly name or class) into the stored class name.
function appClass(input, candidates = []) {
  const v = input.trim().toLowerCase();
  if (!v) return null;
  const hit = [...Object.keys(APP_NAMES), ...candidates].find((cls) => cls === v || appLabel(cls).toLowerCase() === v);
  return hit ?? v;
}

function appTimes(apps) {
  return Object.entries(apps || {}).sort((a, b) => b[1] - a[1]);
}

// Checks the required task fields. Returns { title?, minutes? } messages; empty when valid.
function taskErrors(title, minutes) {
  const errors = {};
  if (!title.trim()) errors.title = "Enter a task title.";
  const m = Number(minutes);
  if (String(minutes).trim() === "") errors.minutes = "Enter the minutes as a number.";
  else if (!Number.isInteger(m) || m < 1) errors.minutes = "Use a whole number, 1 or more.";
  return errors;
}

// Props that mark an input as invalid and link it to its message.
function invalidProps(id, error) {
  return error ? { "aria-invalid": true, "aria-describedby": id } : {};
}

function FieldError({ id, children }) {
  if (!children) return null;
  return (
    <p className="field-error" id={id} role="alert">
      {children}
    </p>
  );
}

export default function TaskApp() {
  const [state, setState] = useState(DEFAULT);
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(0);
  const [theme, setTheme] = useState("light");
  const [perm, setPerm] = useState("default");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [minutes, setMinutes] = useState(25);
  const [trackApp, setTrackApp] = useState("");
  const [watchUrl, setWatchUrl] = useState("");
  const [helper, setHelper] = useState({ online: false, seen: [], open: [] });
  const [editing, setEditing] = useState(null); // { id, title, minutes, app } while the edit modal is open
  const [remarking, setRemarking] = useState(null); // { id, title, text, outcome } while the remarks modal is open; outcome only right after ending
  const [addErrors, setAddErrors] = useState({}); // messages under the Add form's required fields
  const [editErrors, setEditErrors] = useState({}); // same, for the edit modal
  const addTitleRef = useRef(null);
  const addMinutesRef = useRef(null);
  const editTitleRef = useRef(null);
  const editMinutesRef = useRef(null);
  const [loadedId, setLoadedId] = useState(null); // upcoming task shown in the dashboard before play

  // Dropdown choices: apps with a window open right now (from the tracker, refreshed every ~5 s).
  const appPool = [...helper.open].filter((a) => a && !HIDDEN_APPS.includes(a));
  const appOptions = [...new Set(appPool)]
    .filter((a, i, arr) => arr.findIndex((b) => appLabel(b) === appLabel(a)) === i) // one entry per label
    .sort((a, b) => appLabel(a).localeCompare(appLabel(b)));

  const stateRef = useRef(state);
  stateRef.current = state;
  const focusRef = useRef(freshFocus(0));
  const trackerRef = useRef({ online: false, app: null, title: null, idleMs: 0, t: 0 });
  // Written by the tick, read by render: whether the user is away or idle right now.
  const statusRef = useRef({ away: false, idle: false, drifting: false });

  // Load saved data once on the client (avoids server/client mismatch).
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || "null");
      if (saved) {
        setState({ ...DEFAULT, ...saved, session: saved.session || null, finished: saved.finished || [] });
      } else {
        const old = JSON.parse(localStorage.getItem(OLD_KEY) || "null");
        if (old) {
          const tasks = (old.tasks || [])
            .filter((x) => !x.done)
            .map(({ id, title: t, minutes: m, app }) => ({ id, title: t, minutes: m, app: app || null }));
          setState({ ...DEFAULT, tasks });
        }
      }
    } catch {
      // Corrupt data: start fresh.
    }
    focusRef.current = freshFocus(Date.now());
    setTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
    setPerm(permissionState());
    setNow(Date.now());
    setLoaded(true);
  }, []);

  // Save on every change (after load).
  useEffect(() => {
    if (loaded) localStorage.setItem(KEY, JSON.stringify(state));
  }, [state, loaded]);

  // Track any user input as "active" (fallback when the tracker helper is off).
  useEffect(() => {
    const mark = () => {
      focusRef.current.lastActivity = Date.now();
    };
    const events = ["mousemove", "keydown", "pointerdown", "scroll", "touchstart"];
    events.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    return () => events.forEach((e) => window.removeEventListener(e, mark));
  }, []);

  // Poll the activity tracker helper once per second.
  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const r = await fetch(TRACKER_URL, { cache: "no-store" });
        if (!r.ok) throw new Error("bad status");
        const d = await r.json();
        if (!alive) return;
        trackerRef.current = {
          online: !!d.ok,
          app: d.app,
          title: d.title,
          idleMs: d.idleMs,
          t: d.t,
          browser: d.browser || null, // active browser tab, reported by the extension
        };
        setHelper({ online: !!d.ok, seen: d.seen || [], open: d.open || [] });
      } catch {
        if (!alive) return;
        trackerRef.current = { ...trackerRef.current, online: false };
        setHelper((h) => (h.online ? { ...h, online: false } : h));
      }
    };
    poll();
    const id = setInterval(poll, 1000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    setTheme(next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // Storage unavailable: the theme still applies until reload.
    }
  }

  function alertUser(titleText, body) {
    notify(titleText, body);
    setState((prev) => ({
      ...prev,
      log: [{ t: Date.now(), title: titleText, body }, ...prev.log].slice(0, 30),
    }));
  }

  // One tick per second: clock, time alerts, focus monitoring, timeline and app register.
  useEffect(() => {
    const tick = () => {
      const t = Date.now();
      const f = focusRef.current;
      const delta = f.lastTick ? Math.min(t - f.lastTick, 65000) : 0;
      f.lastTick = t;
      setNow(t);

      const s = stateRef.current.session;
      if (!s) {
        statusRef.current = { away: false, idle: false, drifting: false };
        return;
      }
      const key = s.id;

      // On a break only the break clock runs: no focus, drift or time alerts.
      if (s.breakSince != null) {
        f.awaySince = null;
        f.awayNudged = false;
        f.idleAlerted = false;
        statusRef.current = { away: false, idle: false, drifting: false };
        setState((prev) => {
          const ps = prev.session;
          if (!ps || ps.id !== key || ps.breakSince == null) return prev;
          return {
            ...prev,
            session: {
              ...ps,
              segments: addSegment(ps.segments || [], "red", delta),
              stats: { ...ps.stats, breakMs: ps.stats.breakMs + delta },
            },
          };
        });
        return;
      }

      const remaining = remainingOf(s, t);

      // Helper data is used when fresh; otherwise fall back to browser-only signals.
      const tr = trackerRef.current;
      const fresh = tr.online && t - tr.t < TRACKER_STALE_MS;
      const browserAway = document.hidden || !document.hasFocus();
      const idle = fresh ? tr.idleMs > IDLE_MS : !browserAway && t - f.lastActivity > IDLE_MS;
      const tab = tr.browser && t - tr.browser.t < TAB_STALE_MS ? tr.browser : null;
      // A page only counts when the task's app is a browser.
      const watchPage = BROWSER_APPS.includes(s.app) ? s.page : null;
      const onPage = !!tab && BROWSER_APPS.includes(tr.app) && !!watchPage && pageKey(tab.url) === watchPage;
      // Away: not on the task's page (if one is set), else not in the task's app.
      const away = !idle && (fresh && watchPage ? !onPage : fresh && s.app ? tr.app !== s.app : browserAway);

      // Focus drift: not in the task's app (or left the browser tab) for 2 minutes.
      let distraction = 0;
      if (away) {
        if (f.awaySince == null) f.awaySince = t;
        if (!f.awayNudged && t - f.awaySince >= AWAY_NUDGE_MS) {
          f.awayNudged = true;
          alertUser(
            "Focus drift",
            s.app
              ? `You've been outside ${appLabel(s.app)} for 2+ minutes on "${s.title}".`
              : `You've been away from "${s.title}" for 2+ minutes.`
          );
        }
      } else if (f.awaySince != null) {
        if (t - f.awaySince >= AWAY_NUDGE_MS) distraction = 1;
        f.awaySince = null;
        f.awayNudged = false;
      }
      statusRef.current = { away, idle, drifting: away };

      // Idle: no input while on the task.
      if (idle && !f.idleAlerted) {
        f.idleAlerted = true;
        alertUser("Still there?", `No input for 2 min on "${s.title}".`);
      }
      if (!idle) f.idleAlerted = false;

      // Time alerts.
      const warnKey = `${key}:warn`;
      const endKey = `${key}:end`;
      if (remaining > 0 && remaining <= 60000 && !f.alerted.has(warnKey)) {
        f.alerted.add(warnKey);
        alertUser("1 minute left", `Wrap up "${s.title}".`);
      }
      if (remaining <= 0) {
        if (!f.alerted.has(endKey)) {
          f.alerted.add(endKey);
          alertUser("Time's up", `"${s.title}" reached its target. Finish it, take a break, or extend.`);
        }
        const slot = Math.floor(-remaining / OVER_REPEAT_MS);
        const overKey = `${key}:over:${slot}`;
        if (slot >= 1 && !f.alerted.has(overKey)) {
          f.alerted.add(overKey);
          alertUser("Overtime", `"${s.title}" is ${Math.round(-remaining / 60000)} min over.`);
        }
      }

      // Attribute this second to a focus bucket, the timeline, and the app in focus.
      setState((prev) => {
        const ps = prev.session;
        if (!ps || ps.id !== key || ps.breakSince != null) return prev;
        const st = { ...ps.stats };
        if (idle) st.idleMs += delta;
        else if (away) st.awayMs += delta;
        else st.focusedMs += delta;
        st.distractions += distraction;

        if (fresh && tr.app) {
          const apps = { ...(st.apps || {}) };
          apps[tr.app] = (apps[tr.app] || 0) + delta;
          st.apps = apps;
          const reg = st.register || [];
          const last = reg[reg.length - 1];
          if (!last || last.app !== tr.app || last.title !== tr.title) {
            st.register = [...reg, { t, app: tr.app, title: tr.title }].slice(-REGISTER_MAX);
          }
        }
        // Time per browser page (tab title), whether or not the browser is the task's page.
        if (fresh && BROWSER_APPS.includes(tr.app)) {
          const label = (tab && tab.title) || tr.title;
          if (label) {
            const pages = { ...(st.pages || {}) };
            pages[label] = (pages[label] || 0) + delta;
            st.pages = pages;
          }
        }
        // Away while in a browser on another page: remember which page took the time.
        if (away && fresh && watchPage && BROWSER_APPS.includes(tr.app)) {
          const label = (tab && tab.title) || tr.title;
          if (label) {
            const off = { ...(st.offPages || {}) };
            off[label] = (off[label] || 0) + delta;
            st.offPages = off;
          }
        }
        const segments = addSegment(ps.segments || [], idle || away ? "gray" : "green", delta);
        return { ...prev, session: { ...ps, stats: st, segments } };
      });
    };

    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  async function enableNotifications() {
    setPerm(await requestPermission());
  }

  // ---- upcoming tasks ----

  function addTask(e) {
    e.preventDefault();
    const name = title.trim();
    const m = Number(minutes);
    const errors = taskErrors(title, minutes);
    setAddErrors(errors);
    if (errors.title) return addTitleRef.current?.focus();
    if (errors.minutes) return addMinutesRef.current?.focus();
    const app = appClass(trackApp, appPool);
    setState((p) => ({
      ...p,
      tasks: [
        ...p.tasks,
        {
          id: uid(),
          title: name,
          description: description.trim() || null,
          minutes: m,
          app,
          page: BROWSER_APPS.includes(app) ? pageKey(watchUrl) : null,
          pageUrl: BROWSER_APPS.includes(app) ? watchUrl.trim() || null : null,
        },
      ],
    }));
    setTitle("");
    setDescription("");
    setTrackApp("");
    setWatchUrl("");
  }

  function removeTask(id) {
    setState((p) => ({ ...p, tasks: p.tasks.filter((x) => x.id !== id) }));
  }

  function moveTask(id, dir) {
    setState((p) => {
      const arr = [...p.tasks];
      const i = arr.findIndex((x) => x.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= arr.length) return p;
      [arr[i], arr[j]] = [arr[j], arr[i]];
      return { ...p, tasks: arr };
    });
  }

  function openEdit(t) {
    setEditErrors({});
    setEditing({
      id: t.id,
      title: t.title,
      description: t.description || "",
      minutes: String(t.minutes),
      app: appLabel(t.app),
      appRaw: t.app || null,
      pageUrl: t.pageUrl || "",
    });
  }

  // Edit an upcoming task, or the running one. Running: minutes are locked;
  // "override" keeps progress, "reset" restarts the clock, planned slot, tentatives and stats.
  function saveEdit(mode) {
    if (!editing) return;
    const name = editing.title.trim();
    const desc = editing.description.trim() || null;
    // Keep the stored app unless the user changed its label.
    const app = editing.app.trim() === appLabel(editing.appRaw) ? editing.appRaw : appClass(editing.app, appPool);
    const onBrowser = BROWSER_APPS.includes(app);
    const page = onBrowser ? pageKey(editing.pageUrl) : null;
    const pageUrl = onBrowser ? editing.pageUrl.trim() || null : null;
    const t = Date.now();
    const isActive = stateRef.current.session?.id === editing.id;
    const m = isActive ? stateRef.current.session.minutes : Number(editing.minutes);
    const errors = taskErrors(editing.title, editing.minutes);
    if (isActive) delete errors.minutes; // locked while running
    setEditErrors(errors);
    if (errors.title) return editTitleRef.current?.focus();
    if (errors.minutes) return editMinutesRef.current?.focus();

    if (isActive) {
      const reset = mode === "reset";
      if (reset) focusRef.current = freshFocus(t);
      setState((p) => {
        const s = p.session;
        if (!s) return p;
        const base = { ...s, title: name, description: desc, app, page, pageUrl };
        if (!reset) return { ...p, session: base };
        const onBreak = s.breakSince != null;
        return {
          ...p,
          session: {
            ...base,
            startedAt: t,
            extMs: 0,
            lostCreditedMs: 0,
            elapsedMs: 0,
            runningSince: onBreak ? null : t,
            breakSince: onBreak ? t : null,
            tentatives: [],
            segments: [],
            stats: ZERO_STATS,
          },
        };
      });
    } else {
      setState((p) => ({
        ...p,
        tasks: p.tasks.map((x) =>
          x.id === editing.id ? { ...x, title: name, description: desc, minutes: m, app, page, pageUrl } : x
        ),
      }));
    }
    setEditing(null);
  }

  // Starts an upcoming task now (also used by the dashboard play button). One task runs at a time.
  function startTask(id) {
    const s0 = stateRef.current;
    if (s0.session) return;
    const task = s0.tasks.find((x) => x.id === id);
    if (!task) return;
    const t = Date.now();
    focusRef.current = freshFocus(t);
    setState((p) => ({ ...p, tasks: p.tasks.filter((x) => x.id !== id), session: newSession(task, t) }));
    setLoadedId(null);
    alertUser("Started", `${task.title} — ${task.minutes} min${task.app ? ` in ${appLabel(task.app)}` : ""}`);
  }

  // ---- running task ----

  // Break: stops the countdown. Resume: restarts it and records a tentative finish time.
  function toggleBreak() {
    const t = Date.now();
    focusRef.current.lastActivity = t;
    setState((p) => {
      const s = p.session;
      if (!s) return p;
      if (s.breakSince == null) {
        const elapsedMs = s.elapsedMs + (t - s.runningSince);
        return { ...p, session: { ...s, elapsedMs, runningSince: null, breakSince: t } };
      }
      const resumed = { ...s, runningSince: t, breakSince: null };
      return { ...p, session: { ...resumed, tentatives: [...s.tentatives, t + remainingOf(resumed, t)] } };
    });
  }

  // Extend: adds all away/idle time not yet credited, turns it blue on the bar,
  // and records a tentative finish time.
  function extendNow() {
    const t = Date.now();
    setState((p) => {
      const s = p.session;
      if (!s) return p;
      const amount = s.stats.awayMs + s.stats.idleMs - s.lostCreditedMs;
      if (amount <= 0) return p;
      const ext = {
        ...s,
        extMs: s.extMs + amount,
        lostCreditedMs: s.lostCreditedMs + amount,
        segments: creditSegments(s.segments || []),
      };
      return { ...p, session: { ...ext, tentatives: [...s.tentatives, t + remainingOf(ext, t)] } };
    });
  }

  // Finish (completed) or Discard (uncompleted). Either way the task moves to "Finished today".
  function endSession(outcome) {
    const s = stateRef.current.session;
    if (!s) return;
    if (outcome === "discarded" && !window.confirm("Discard this task? It will be listed as uncompleted.")) return;
    const t = Date.now();
    const record = {
      id: uid(),
      title: s.title,
      description: s.description || null,
      remarks: null, // optional, added from the remarks modal
      minutes: s.minutes,
      app: s.app,
      outcome,
      day: todayKey(),
      startedAt: s.startedAt,
      endedAt: t,
      extMs: s.extMs,
      tentatives: s.tentatives,
      focusedMs: s.stats.focusedMs,
      awayMs: s.stats.awayMs,
      idleMs: s.stats.idleMs,
      breakMs: s.stats.breakMs,
      distractions: s.stats.distractions,
      apps: s.stats.apps,
      offPages: s.stats.offPages || {},
    };
    focusRef.current = freshFocus(t);
    setState((p) => ({ ...p, session: null, finished: [record, ...p.finished] }));
    // The task has already ended, so time spent writing remarks isn't counted.
    setRemarking({ id: record.id, title: record.title, text: "", outcome });
    alertUser(
      outcome === "completed" ? "Task finished" : "Task discarded",
      `${s.title}${outcome === "completed" ? " — well done." : " — recorded as uncompleted."}`
    );
  }

  function openRemarks(r) {
    setRemarking({ id: r.id, title: r.title, text: r.remarks || "", outcome: null });
  }

  function saveRemarks() {
    if (!remarking) return;
    const remarks = remarking.text.trim() || null;
    setState((p) => ({
      ...p,
      finished: p.finished.map((r) => (r.id === remarking.id ? { ...r, remarks } : r)),
    }));
    setRemarking(null);
  }

  function removeRecord(id) {
    setState((p) => ({ ...p, finished: p.finished.filter((r) => r.id !== id) }));
  }

  if (!loaded) {
    return (
      <main className="wrap">
        <p className="muted">Loading…</p>
      </main>
    );
  }

  // ---- derived values for rendering ----
  const tr = trackerRef.current;
  const helperFresh = helper.online && now - tr.t < TRACKER_STALE_MS;
  const tabLive = !!tr.browser && now - tr.browser.t < TAB_STALE_MS;
  const s = state.session;
  const st = statusRef.current;
  const onBreak = !!s && s.breakSince != null;
  const work = s ? workElapsed(s, now) : 0;
  const target = s ? s.minutes * 60000 + s.extMs : 0;
  const remaining = s ? target - work : 0;
  const over = !!s && remaining < 0;
  const plannedEnd = s ? s.startedAt + s.minutes * 60000 : 0;
  const lost = s ? s.stats.awayMs + s.stats.idleMs - s.lostCreditedMs : 0;
  const stats = s ? s.stats : ZERO_STATS;
  const apps = appTimes(stats.apps);
  const appTotal = apps.reduce((a, [, ms]) => a + ms, 0);
  const register = stats.register || [];
  const pages = appTimes(stats.pages);
  const pagesTotal = pages.reduce((a, [, ms]) => a + ms, 0);
  const todays = state.finished.filter((r) => r.day === todayKey());
  const todaysAlerts = state.log.filter((l) => dayKey(l.t) === todayKey());
  const segs = s ? s.segments || [] : [];
  const scale = s ? Math.max(target, work) + stats.breakMs : 1;

  // Dashboard task: the running one, else the loaded upcoming one (first by default).
  const upcoming = state.tasks;
  const loadedTask = s ? null : upcoming.find((x) => x.id === loadedId) || upcoming[0] || null;
  const loadedIdx = loadedTask ? upcoming.findIndex((x) => x.id === loadedTask.id) : -1;
  const shownRemaining = s ? remaining : loadedTask ? loadedTask.minutes * 60000 : 0;
  const shownTarget = s ? s.minutes * 60000 : loadedTask ? loadedTask.minutes * 60000 : 0;

  function loadStep(dir) {
    const j = loadedIdx + dir;
    if (j >= 0 && j < upcoming.length) setLoadedId(upcoming[j].id);
  }

  let status = { label: "Ready", cls: "muted" };
  if (s) {
    if (onBreak) status = { label: "On break", cls: "brk" };
    else if (over) status = { label: "Overtime", cls: "bad" };
    else if (st.drifting) status = { label: "Away from task", cls: "bad" };
    else if (st.idle) status = { label: "Idle", cls: "warn" };
    else status = { label: "On track", cls: "good" };
  }

  // App class for the Edit dialog's current choice, and for the Add form's current choice.
  const editAppClass = editing
    ? editing.app.trim() === appLabel(editing.appRaw)
      ? editing.appRaw
      : appClass(editing.app, appPool)
    : null;
  const trackAppClass = appClass(trackApp, appPool);
  // The browser-extension status only matters when a browser task with a page is loaded or running.
  const loadedPage = !!loadedTask && BROWSER_APPS.includes(loadedTask.app) && !!loadedTask.page;
  const pageTaskActive = s ? BROWSER_APPS.includes(s.app) && !!s.page : loadedPage;
  // The Browser pages box only appears for browser tasks.
  const pageBoxVisible = s ? BROWSER_APPS.includes(s.app) : BROWSER_APPS.includes(loadedTask?.app);

  return (
    <main className="wrap">
      <header className="top">
        <h1>Focus Timer</h1>
        {perm === "granted" && <span className="pill good">Notifications on</span>}
        {perm === "denied" && <span className="pill bad">Notifications blocked in browser settings</span>}
        {perm === "default" && <button onClick={enableNotifications}>Enable notifications</button>}
        {perm === "unsupported" && <span className="pill warn">Notifications not supported here</span>}
        {helper.online ? (
          <span className="pill good">Activity tracker on</span>
        ) : (
          <span className="pill warn">Activity tracker off: run npm run tracker</span>
        )}
        {pageTaskActive &&
          (tabLive ? (
            <span className="pill good">Browser extension on</span>
          ) : (
            <span className="pill warn">Browser extension off (page tracking unavailable)</span>
          ))}
        <button className="theme-toggle" onClick={toggleTheme}>
          {theme === "dark" ? "☀ Light" : "☾ Dark"}
        </button>
      </header>

      <section className="card dash">
        <div className="player-row">
          <button
            className="player"
            onClick={() => loadStep(-1)}
            disabled={!!s || loadedIdx <= 0}
            title={s ? "Finish or discard the task first to load another task" : "Previous task"}
            aria-label="Previous task"
          >
            {ICON.prev}
          </button>
          <button
            className="player play"
            onClick={() => (s ? toggleBreak() : startTask(loadedTask.id))}
            disabled={!s && !loadedTask}
            title={
              s
                ? onBreak
                  ? "Resume from break"
                  : "Take a break"
                : loadedTask
                ? "Start this task"
                : "Add a task to Upcoming first"
            }
            aria-label={s ? (onBreak ? "Resume from break" : "Break") : "Start task"}
          >
            {s && !onBreak ? ICON.pause : ICON.play}
          </button>
          <button
            className="player"
            onClick={() => loadStep(1)}
            disabled={!!s || loadedIdx < 0 || loadedIdx >= upcoming.length - 1}
            title={s ? "Finish or discard the task first to load another task" : "Next task"}
            aria-label="Next task"
          >
            {ICON.next}
          </button>
          <div className="loaded-info">
            <h2>{s ? s.title : loadedTask ? loadedTask.title : "No task loaded"}</h2>
            <p className="muted">
              {s
                ? `${s.minutes} min${s.app ? ` · ${appLabel(s.app)}` : ""}`
                : loadedTask
                ? `${loadedTask.minutes} min${loadedTask.app ? ` · ${appLabel(loadedTask.app)}` : ""} · ${
                    loadedIdx + 1
                  } of ${upcoming.length} upcoming`
                : "Add a task in Upcoming to load it here."}
            </p>
            {(s || loadedTask)?.description && <p className="muted desc">{(s || loadedTask).description}</p>}
          </div>
          {s && <span className={`pill ${status.cls}`}>{status.label}</span>}
        </div>

        <div className={`clock ${over ? "over" : onBreak ? "paused" : ""}`}>
          {over ? "Over by " : "Left "}
          {fmt(Math.abs(shownRemaining))}
        </div>
        {s ? (
          <>
          <p className="muted">
            Planned: <strong>{clockTime(s.startedAt)} – {clockTime(plannedEnd)}</strong>
            {" · "}
            {onBreak ? "On break: timer paused. " : ""}Worked {fmt(work)} of {fmt(target)}
          </p>
          <p className="muted">
            Tracking: {s.app ? appLabel(s.app) : "browser focus"}
            {s.pageUrl && BROWSER_APPS.includes(s.app) ? ` · Page: ${s.pageUrl}` : ""}
            {helperFresh ? ` · Now in: ${appLabel(tr.app)}` : ""}
          </p>
          </>
        ) : (
          <p className="muted">{loadedTask ? "Press play to start. The timer starts from the full time." : "Nothing running."}</p>
        )}

        <div className="timeline-wrap">
          <div className="timeline">
            {segs.map((sg, i) => (
              <div
                key={i}
                className={`tseg ${sg.type}`}
                style={{ width: `${(100 * sg.ms) / scale}%` }}
                title={`${SEG_LABEL[sg.type]}: ${fmt(sg.ms)}`}
              />
            ))}
          </div>
          <div className="tlabels">
            <span>{s ? `Started ${clockTime(s.startedAt)}` : ""}</span>
            <span>
              Target {minLabel(shownTarget)}
              {s && (s.extMs > 0 || stats.breakMs > 0) ? ` · Estimated ${minLabel(target)}` : ""}
            </span>
          </div>
        </div>

        {s && (
          <div className="btns">
            <button className="brk" onClick={toggleBreak}>
              {onBreak ? "Resume from break" : "Break"}
            </button>
            {lost > 0 && <button onClick={extendNow}>Extend +{fmt(lost)}</button>}
            <button className="finish" onClick={() => endSession("completed")}>
              Finish
            </button>
            <button onClick={() => openEdit(s)}>Edit</button>
            <button onClick={() => endSession("discarded")}>Discard</button>
          </div>
        )}

        <div className="stats">
          <Stat label="Focused" value={fmt(stats.focusedMs)} />
          <Stat label="Away" value={fmt(stats.awayMs)} />
          <Stat label="Idle" value={fmt(stats.idleMs)} />
          <Stat label="Break" value={fmt(stats.breakMs)} />
          <Stat label="Focus score" value={pctText(focusScore(stats))} />
        </div>

        <div className="subgrid">
          <div className="subbox">
            <h4>Where the time went</h4>
            <div className="scroll">
              {apps.length === 0 && <p className="muted">No app time yet.</p>}
              <ul className="log">
                {apps.map(([name, ms]) => (
                  <li key={name}>
                    <strong>{appLabel(name)}</strong> — {fmt(ms)}{" "}
                    <span className="muted">({Math.round((100 * ms) / appTotal)}%)</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          {pageBoxVisible && (
          <div className="subbox">
            <h4>Browser pages</h4>
            <div className="scroll">
              {pages.length === 0 && <p className="muted">No browser time yet.</p>}
              <ul className="log">
                {pages.map(([name, ms]) => (
                  <li key={name}>
                    <strong>{name}</strong> — {fmt(ms)}{" "}
                    <span className="muted">({Math.round((100 * ms) / pagesTotal)}%)</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          )}
          <div className="subbox">
            <h4>Tentative finish times</h4>
            <div className="scroll">
              {s && s.tentatives.length === 0 && (
                <p className="muted">Appears after a break resumes or you extend.</p>
              )}
              <ul className="log">
                {s &&
                  s.tentatives.map((ft, i) => (
                    <li key={`${ft}-${i}`}>
                      Tentative {i + 1}: <strong>{clockTime(ft)}</strong>
                    </li>
                  ))}
                {s && (over || s.tentatives.length > 0) && (
                  <li>
                    Estimated finish:{" "}
                    <strong>{over ? "?" : clockTime(s.tentatives[s.tentatives.length - 1])}</strong>
                  </li>
                )}
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section className="card">
        <h3>Upcoming</h3>
        <form onSubmit={addTask} noValidate>
          <div className="row add">
            <input
              ref={addTitleRef}
              placeholder="Task, e.g. Typing practice"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setAddErrors((x) => ({ ...x, title: undefined }));
              }}
              aria-label="Task title"
              aria-required="true"
              {...invalidProps("add-title-error", addErrors.title)}
            />
            <input
              ref={addMinutesRef}
              type="number"
              min="1"
              className="mins"
              value={minutes}
              onChange={(e) => {
                setMinutes(e.target.value);
                setAddErrors((x) => ({ ...x, minutes: undefined }));
              }}
              aria-label="Minutes"
              aria-required="true"
              {...invalidProps("add-minutes-error", addErrors.minutes)}
            />
          </div>
          {(addErrors.title || addErrors.minutes) && (
            <div className="add-errors">
              <FieldError id="add-title-error">{addErrors.title}</FieldError>
              <FieldError id="add-minutes-error">{addErrors.minutes}</FieldError>
            </div>
          )}
          <div className="row add">
            <textarea
              rows={2}
              placeholder="Description (optional)"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              aria-label="Description"
            />
          </div>
          <div className="row add">
            <select value={trackApp} onChange={(e) => setTrackApp(e.target.value)} aria-label="App to track">
              <option value="">No app (browser focus only)</option>
              {[...new Set([...appOptions.map((a) => appLabel(a)), trackApp].filter(Boolean))].map((label) => (
                <option key={label} value={label}>
                  {label}
                </option>
              ))}
            </select>
            <button className="primary">Add</button>
          </div>
          {BROWSER_APPS.includes(trackAppClass) && (
            <div className="row add">
              <input
                placeholder="Page to track, e.g. a YouTube video link (optional)"
                value={watchUrl}
                onChange={(e) => setWatchUrl(e.target.value)}
              />
            </div>
          )}
        </form>

        <ol className="tasks">
          {upcoming.length === 0 && <li className="muted">No upcoming tasks.</li>}
          {upcoming.map((t, i) => (
            <li key={t.id} className={loadedTask && loadedTask.id === t.id ? "active" : ""}>
              <div className="grow">
                <strong>{t.title}</strong>{" "}
                <span className="muted">
                  {t.minutes} min{t.app ? ` · ${appLabel(t.app)}` : ""}
                </span>
                {t.description && <p className="muted desc">{t.description}</p>}
              </div>
              <div className="btns">
                <button onClick={() => moveTask(t.id, -1)} disabled={i === 0} aria-label="Move up">
                  ↑
                </button>
                <button
                  onClick={() => moveTask(t.id, 1)}
                  disabled={i === upcoming.length - 1}
                  aria-label="Move down"
                >
                  ↓
                </button>
                <button className="primary" onClick={() => startTask(t.id)} disabled={!!s}>
                  Start task now
                </button>
                <button onClick={() => openEdit(t)}>Edit</button>
                <button onClick={() => removeTask(t.id)}>Remove</button>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section className="card">
        <h3>Finished today</h3>
        {todays.length === 0 && (
          <p className="muted">Completed and discarded tasks appear here until the end of the day.</p>
        )}
        {todays.map((r) => (
          <RecordRow key={r.id} r={r} onRemove={() => removeRecord(r.id)} onRemarks={() => openRemarks(r)} />
        ))}
      </section>

      <section className="card">
        <h3>Activity register (current task)</h3>
        {register.length === 0 && (
          <p className="muted">
            {helper.online
              ? "Switch windows and it will be recorded here."
              : "Start the activity tracker (npm run tracker) to record the apps and windows you use."}
          </p>
        )}
        <div className="scroll">
          <ul className="log">
            {[...register].reverse().slice(0, 100).map((r, i) => (
              <li key={`${r.t}-${i}`}>
                <span className="muted">{new Date(r.t).toLocaleTimeString()}</span>{" "}
                <strong>{appLabel(r.app)}</strong>
                {r.title ? <span className="muted"> — {r.title}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="card">
        <h3>Alerts today</h3>
        {todaysAlerts.length === 0 && <p className="muted">Alerts appear here too, in case notifications are off.</p>}
        <div className="scroll">
          <ul className="log">
            {todaysAlerts.map((l, i) => (
              <li key={`${l.t}-${i}`}>
                <span className="muted">{new Date(l.t).toLocaleTimeString()}</span>{" "}
                <strong>{l.title}</strong> — {l.body}
              </li>
            ))}
          </ul>
        </div>
      </section>

      {remarking && (
        <div className="modal-backdrop" onClick={() => setRemarking(null)}>
          <div
            className="modal card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="remarks-heading"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="remarks-heading">
              {remarking.outcome === "completed"
                ? "Task finished"
                : remarking.outcome === "discarded"
                ? "Task discarded"
                : "Remarks"}
            </h3>
            <p className="muted desc">{remarking.title}</p>
            <label className="remarks-field">
              Remarks (optional)
              <textarea
                rows={2}
                autoFocus
                placeholder="How did it go?"
                value={remarking.text}
                onChange={(e) => setRemarking({ ...remarking, text: e.target.value })}
              />
            </label>
            <div className="btns modal-actions">
              <button onClick={() => setRemarking(null)}>{remarking.outcome ? "Skip" : "Cancel"}</button>
              <button className="primary" onClick={saveRemarks}>
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {editing && (
        <div className="modal-backdrop" onClick={() => setEditing(null)}>
          <div className="modal card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h3>Edit task</h3>
            {s && s.id === editing.id && (
              <p className="warn-text">
                This task is running, so its minutes are locked. <strong>Override</strong> applies the new title, description or app
                and keeps your progress. <strong>Reset</strong> applies them and restarts the clock, planned slot,
                tentative times and stats.
              </p>
            )}
            <label>
              Title
              <input
                ref={editTitleRef}
                value={editing.title}
                onChange={(e) => {
                  setEditing({ ...editing, title: e.target.value });
                  setEditErrors((x) => ({ ...x, title: undefined }));
                }}
                aria-required="true"
                {...invalidProps("edit-title-error", editErrors.title)}
              />
            </label>
            <FieldError id="edit-title-error">{editErrors.title}</FieldError>
            <label>
              Description (optional)
              <textarea
                rows={2}
                value={editing.description}
                onChange={(e) => setEditing({ ...editing, description: e.target.value })}
              />
            </label>
            <label>
              Minutes
              <input
                ref={editMinutesRef}
                type="number"
                min="1"
                value={editing.minutes}
                disabled={!!s && s.id === editing.id}
                onChange={(e) => {
                  setEditing({ ...editing, minutes: e.target.value });
                  setEditErrors((x) => ({ ...x, minutes: undefined }));
                }}
                aria-required="true"
                {...invalidProps("edit-minutes-error", editErrors.minutes)}
              />
            </label>
            <FieldError id="edit-minutes-error">{editErrors.minutes}</FieldError>
            <label>
              App to track
              <select value={editing.app} onChange={(e) => setEditing({ ...editing, app: e.target.value })}>
                <option value="">None (browser focus only)</option>
                {[...new Set([...appOptions.map((a) => appLabel(a)), editing.app].filter(Boolean))].map((label) => (
                  <option key={label} value={label}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {BROWSER_APPS.includes(editAppClass) && (
              <label>
                Page to track (optional)
                <input
                  placeholder="e.g. a YouTube video link"
                  value={editing.pageUrl}
                  onChange={(e) => setEditing({ ...editing, pageUrl: e.target.value })}
                />
              </label>
            )}
            <div className="btns modal-actions">
              <button onClick={() => setEditing(null)}>Cancel</button>
              {s && s.id === editing.id ? (
                <>
                  <button onClick={() => saveEdit("reset")}>Reset</button>
                  <button className="primary" onClick={() => saveEdit("override")}>
                    Override
                  </button>
                </>
              ) : (
                <button className="primary" onClick={() => saveEdit("save")}>
                  Save
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

// One finished (completed or discarded) task with its full tracking summary.
function RecordRow({ r, onRemove, onRemarks }) {
  const total = r.focusedMs + r.awayMs + r.idleMs + r.breakMs;
  const seg = (ms) => (total ? `${(100 * ms) / total}%` : "0%");
  const others = appTimes(r.apps).filter(([a]) => a !== r.app);
  const offPages = appTimes(r.offPages);
  const completed = r.outcome === "completed";
  const originalEnd = r.startedAt + r.minutes * 60000;

  return (
    <div className="record">
      <div className="row between">
        <div>
          <strong>{r.title}</strong>{" "}
          <span className={`pill ${completed ? "good" : "bad"}`}>
            {completed ? "Completed" : "Discarded (uncompleted)"}
          </span>
        </div>
        <button className="x" onClick={onRemove} aria-label="Remove from finished list">
          ×
        </button>
      </div>
      {r.description && <p className="muted desc">{r.description}</p>}
      <p className="muted">
        Original: {clockTime(r.startedAt)} – {clockTime(originalEnd)} · Final: {clockTime(r.startedAt)} –{" "}
        {clockTime(r.endedAt)}
      </p>
      <p className="muted">
        Target: {r.minutes} min · Final time: {fmt(r.endedAt - r.startedAt)}
        {r.extMs > 0 ? ` (extended +${fmt(r.extMs)})` : ""} · Focus {pctText(focusScore(r))}
      </p>
      <div className="segbar">
        <div className="seg focus" style={{ width: seg(r.focusedMs) }} />
        <div className="seg away" style={{ width: seg(r.awayMs + r.idleMs) }} />
        <div className="seg break" style={{ width: seg(r.breakMs) }} />
      </div>
      <p className="muted legend">
        <span className="dot focus" />
        Focused {fmt(r.focusedMs)} <span className="dot away" />
        Away/idle {fmt(r.awayMs + r.idleMs)} <span className="dot break" />
        Break {fmt(r.breakMs)}
      </p>
      {r.tentatives.length > 0 && (
        <p className="muted">Tentative finish: {r.tentatives.map((t) => clockTime(t)).join(" → ")}</p>
      )}
      <p className="muted">
        Distractions (away 2+ min): {r.distractions ?? 0}
      </p>
      <p className="muted">
        Distracted apps:{" "}
        {others.length ? others.map(([a, ms]) => `${appLabel(a)} ${fmt(ms)}`).join(", ") : "none"}
      </p>
      {offPages.length > 0 && (
        <p className="muted">
          Other browser pages: {offPages.map(([name, ms]) => `${name} ${fmt(ms)}`).join(", ")}
        </p>
      )}
      {r.remarks && (
        <p className="desc remarks">
          <strong>Remarks:</strong> {r.remarks}
        </p>
      )}
      <button className="small" onClick={onRemarks}>
        {r.remarks ? "Edit remarks" : "Add remarks"}
      </button>
    </div>
  );
}

function Stat({ label, value }) {
  return (
    <div className="stat">
      <div className="muted">{label}</div>
      <div className="sv">{value}</div>
    </div>
  );
}
