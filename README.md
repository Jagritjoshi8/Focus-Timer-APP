# Focus Timer

Focus Timer is a local task and focus-tracking web app built with Next.js and React. It lets a user plan tasks, run one timed task at a time, take breaks, extend time for away/idle periods, and review the applications and browser pages used during a session.

The app is named "Focus Timer" in the interface and is packaged as `focus-timer` in `package.json`.

<img width="1237" height="950" alt="image" src="https://github.com/user-attachments/assets/b5f6f982-7d1c-4577-bd73-c511ccae21a2" />
<img width="1229" height="1048" alt="image" src="https://github.com/user-attachments/assets/fe78caa7-f081-4728-8004-7e30f4183d61" />
<img width="1218" height="958" alt="image" src="https://github.com/user-attachments/assets/f4f87277-4963-4ccb-b6c8-a1ba8fac3d12" />

## Features

- Add, edit, reorder, start, and remove upcoming tasks.
- Assign a task to an application and, for supported browsers, an optional page URL.
- Run a task timer with break and resume controls.
- Extend a running task by crediting away or idle time.
- Complete or discard tasks and add remarks afterward.
- Review focus, away, idle, break, and overtime statistics.
- View a time breakdown by application and browser page.
- View tentative finish times and an activity register for the current task.
- Receive browser notifications and an in-page audio cue when notifications are enabled.
- Persist tasks and session data in browser `localStorage`.
- Optionally use a Linux activity tracker and a Chromium browser extension for application/window and browser-tab tracking.

## How the pieces work

### Web app

The Next.js app is the primary interface. It stores its data under `task-reminder-v2` in `localStorage` (with migration from `task-reminder-v1`) and stores the theme under `focus-timer-theme`.

The app polls `http://127.0.0.1:4001/sample` once per second. If the tracker is unavailable, the interface remains usable and falls back to user-input activity detection.

### Activity tracker

`tracker/tracker.mjs` is an optional local HTTP helper for Linux/GNOME sessions. It reports GNOME idle time and tab data reported by the browser extension to the web app. On X11 it can also use `xprop` to discover the active window and open windows. On Wayland, native GNOME windows are not exposed through the X11 `_NET_*` properties, so the tracker adds a best-effort process-name fallback for the open-app dropdown; accurate native-Wayland active-window tracking requires desktop/session support that is not available through the restricted GNOME D-Bus interface on all systems.

The tracker does not send activity data to a remote service. It listens only on `127.0.0.1`.

The tracker is designed primarily for GNOME on X11 and requires:

- `xprop` for X11 window discovery
- GNOME/Mutter idle monitoring through `gdbus`
- Wayland sessions receive GNOME idle data and a best-effort open-app process fallback

It may not work or may provide limited active-window results on other desktop environments, display systems, or operating systems.

### Browser extension

`browser-extension/` contains an unpacked Manifest V3 Chromium extension. It reports active tab URL and title changes to `http://127.0.0.1:4001/browser`. Tab reporting is optional and is mainly useful for tasks assigned to a browser page.

## Prerequisites

- Node.js 18.18 or newer (Node.js 20 LTS or 22 LTS is recommended)
- npm
- A modern browser
- Git, if cloning the repository

For full Linux activity tracking:

- GNOME on X11
- `xprop`
- `gdbus`

On Debian/Ubuntu, these tools can usually be provided by:

```bash
sudo apt-get update
sudo apt-get install x11-utils libglib2.0-bin
```

Package availability and GNOME idle-monitor support vary by distribution.

## Local setup

### 1. Clone the repository

```bash
git clone <repository-url>
cd task_reminder_app
```

If the project is already on disk, open a terminal in the project directory instead.

### 2. Install dependencies

```bash
npm install
```

This project includes `package-lock.json`, so `npm ci` is also appropriate for a reproducible clean install:

```bash
npm ci
```

### 3. Start the web app

```bash
npm run dev
```

Open <http://localhost:3000>.

For an optimized production build and local production server:

```bash
npm run build
npm run start
```

## Optional: start the activity tracker

In a second terminal, from the project directory:

```bash
npm run tracker
```

The tracker runs at `http://127.0.0.1:4001` and exposes its latest sample at `http://127.0.0.1:4001/sample`.

To use a different local port:

```bash
TRACKER_PORT=4010 npm run tracker
```

The web app is currently configured to request port `4001`; changing `TRACKER_PORT` also requires updating `TRACKER_URL` in `app/TaskApp.js` and `TRACKER_URL` in `browser-extension/background.js` to match.

If `gdbus` or `xprop` is missing or cannot access the session, the web app can still run, but tracker status will be unavailable or incomplete.

## Optional: load the browser extension

The included extension requires Chrome's/Chromium's unpacked-extension support. It reports the active tab to the local tracker and is optional for the rest of the app.

### Chrome

1. Start the web app with `npm run dev`.
2. In another terminal, start the tracker with `npm run tracker`.
3. Open `chrome://extensions` in Chrome.
4. Turn on **Developer mode** (usually in the top-right corner).
5. Select **Load unpacked**.
6. Choose the project's `browser-extension/` directory (the directory containing `manifest.json`, not the project root).
7. Confirm **Focus Timer Tab Reporter** appears in the extension list and has no load error.
8. Optionally pin the extension from Chrome's toolbar puzzle-piece menu.

Chrome may remain at the extension Details page after loading. Opening or switching tabs should cause the extension to report the active tab.

### Microsoft Edge

1. Complete the tracker and web-app startup steps above.
2. Open `edge://extensions`.
3. Turn on **Developer mode**.
4. Select **Load unpacked**.
5. Choose the project's `browser-extension/` directory.
6. Confirm **Focus Timer Tab Reporter** is listed and enabled.

### Brave

1. Complete the tracker and web-app startup steps above.
2. Open `brave://extensions`.
3. Turn on **Developer mode**.
4. Select **Load unpacked**.
5. Choose the project's `browser-extension/` directory.
6. Confirm **Focus Timer Tab Reporter** is listed and enabled.

Other Chromium-based browsers generally use a similar `browser://extensions` page and unpacked-load action.

### Verify the extension

Keep the tracker running, then switch or reload a tab. Open <http://127.0.0.1:4001/sample> and confirm that the JSON response has a recent `browser` object containing the active tab URL and title. The web app will show the browser-extension status once it receives this report.

The extension reports tab changes and window-focus changes, and sends a heartbeat approximately every 30 seconds. If tracking is not updated:

- Check that the tracker terminal is running and port `4001` is available.
- Open the extension's Details page and inspect its service worker console.
- Confirm the extension is enabled and was loaded from `browser-extension/`, not an archive or the project root.
- Reload the extension and the web app after changing tracker ports or extension code.
- Some browsers require their user gesture or private/incognito setting before an unpacked extension runs in those contexts.

Unpacked extensions are local development installations and may be removed or disabled by browser updates or browser policy. Firefox's current extension support and this Chrome-oriented extension API usage are not covered by these setup instructions.

## Browser permissions

Use **Enable notifications** in the app when prompted. Notification permission is controlled by the browser and can be changed or revoked in browser site settings.

The app uses Web Audio as well as browser notifications. Audio may require a prior user interaction, depending on browser policy.

## Data and privacy

- Task, running-session, and finished-task data is stored locally in browser `localStorage`.
- Clearing site data for the app removes this stored data.
- The activity tracker and browser extension communicate only over loopback HTTP in the default setup.
- No environment variables or external API credentials are required by the included scripts.

## Available npm scripts

| Script | Description |
| --- | --- |
| `npm run dev` | Start the Next.js development server |
| `npm run build` | Create an optimized production build |
| `npm run start` | Run the built Next.js production server |
| `npm run tracker` | Start the optional local Linux activity tracker |

## Troubleshooting

### Tracker is shown as offline

- Confirm `npm run tracker` is running.
- Open <http://127.0.0.1:4001/sample> in the same machine.
- Confirm `xprop` and `gdbus` are installed.
- Confirm the desktop session is GNOME. Native active-window tracking is most reliable on X11; Wayland support for open-app discovery is a process-name fallback.

### Browser extension is shown as offline

- Confirm the tracker is running.
- Confirm the extension is loaded and enabled.
- Confirm the tracker URL is port `4001` in both tracker/app and extension configuration.
- Check the extension's service worker console for request or permission errors.

### Notifications do not appear

- Grant notification permission for `http://localhost:3000`.
- Check the browser and operating-system notification settings.
- Remember that notification support and permission behavior vary by browser.

### Local state unexpectedly resets

Browser `localStorage` is origin- and browser-profile-specific. Use the same browser profile and origin (`http://localhost:3000` rather than a different hostname or port) to retain the app's data.
