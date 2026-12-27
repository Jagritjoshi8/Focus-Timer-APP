// Browser notification + sound helpers.
// Notifications only appear if the user has granted permission (see requestPermission).

export function permissionState() {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission; // "default" | "granted" | "denied"
}

export async function requestPermission() {
  if (permissionState() === "unsupported") return "unsupported";
  return Notification.requestPermission();
}

let audioCtx = null;

export function beep(freq = 880, ms = 220) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.frequency.value = freq;
    gain.gain.value = 0.12;
    osc.connect(gain).connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + ms / 1000);
  } catch {
    // Audio may be blocked until the user interacts with the page; ignore.
  }
}

export function notify(title, body) {
  beep();
  if (permissionState() === "granted") {
    try {
      new Notification(title, { body });
    } catch {
      // Some browsers throw outside a secure context; the in-app log still shows it.
    }
  }
}
