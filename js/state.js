/* Shared helpers, constants and local storage. */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const pad = (n) => String(n).padStart(2, "0");
export const esc = (v) =>
  String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < String(str).length; i++) {
    h ^= String(str).charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function pseudo(seed) {
  let t = (seed + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export function fmtClock(ms, forceHours = false) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h || forceHours) return `${h}:${pad(m)}:${pad(s)}`;
  return `${pad(m)}:${pad(s)}`;
}

export function fmtDur(ms) {
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "under a minute";
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

export function dateKey(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function whenLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Unknown time";
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return `Today, ${time}`;
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday, ${time}`;
  return `${d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}, ${time}`;
}

export function shortDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

export function timeWindow(hour) {
  if (hour < 5) return "night";
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  if (hour < 22) return "evening";
  return "night";
}

export function windowLabel(w) {
  return { morning: "Morning", afternoon: "Afternoon", evening: "Evening", night: "Late night" }[w] || "—";
}

export const LS = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (err) {
      console.warn("[FocusTrace] storage failed", err);
      return false;
    }
  },
  del(key) {
    try {
      localStorage.removeItem(key);
    } catch {}
  }
};

export const K = {
  settings: "ft.settings.v1",
  sessions: "ft.sessions.v1",
  onboarded: "ft.onboarded.v1"
};

export const DEFAULT_SETTINGS = {
  cameraId: "",
  sensitivity: "balanced",
  quality: "balanced",
  breakMin: 25,
  sound: false,
  mirror: true,
  overlay: true,
  goal: 25
};

export const WEIGHTS = { focused: 100, distracted: 45, drowsy: 25, away: 0, tabaway: 0 };

export const STATE_META = {
  focused: { label: "Focused", cls: "state-focus", color: "#d4ff3f" },
  distracted: { label: "Distracted", cls: "state-dist", color: "#ffc266" },
  drowsy: { label: "Drowsy", cls: "state-drowsy", color: "#b494ff" },
  away: { label: "Away", cls: "state-away", color: "#6d747f" },
  tabaway: { label: "Tab away", cls: "state-tab", color: "#5fa8ff" },
  paused: { label: "Paused", cls: "state-paused", color: "#9aa0a9" },
  starting: { label: "Starting", cls: "state-paused", color: "#9aa0a9" }
};

/* Thresholds per sensitivity. Lower values = more sensitive.
   yaw and pitchDown are degrees away from the measured neutral pose.
   slouch is a 0..1 score from the posture model. */
export const THRESHOLDS = {
  relaxed: { yaw: 24, gazeH: 0.52, gazeV: 0.62, blink: 0.62, slouch: 0.72, pitchDown: 44 },
  balanced: { yaw: 18, gazeH: 0.40, gazeV: 0.52, blink: 0.50, slouch: 0.58, pitchDown: 38 },
  strict: { yaw: 13, gazeH: 0.30, gazeV: 0.42, blink: 0.38, slouch: 0.44, pitchDown: 32 }
};

export function loadSettings() {
  const stored = LS.get(K.settings, {});
  return { ...DEFAULT_SETTINGS, ...(stored && typeof stored === "object" ? stored : {}) };
}

export function saveSettings(settings) {
  LS.set(K.settings, settings);
}

export function loadSessions() {
  const list = LS.get(K.sessions, []);
  return Array.isArray(list) ? list : [];
}

export function saveSessions(list) {
  return LS.set(K.sessions, list);
}

export function scoreColor(score) {
  if (score >= 80) return "#d4ff3f";
  if (score >= 60) return "#ffc266";
  return "#ff7d7d";
}

export function scoreClass(score) {
  if (score >= 80) return "high";
  if (score >= 60) return "mid";
  return "low";
}

export function verdictFor(score) {
  if (score >= 85) return "Strong session. Your attention stayed with the work — protect whatever made this easy.";
  if (score >= 70) return "Good session. A couple of patterns cost you time, and they are fixable.";
  if (score >= 55) return "Mixed session. You did get focused blocks; the breaks between them were expensive.";
  if (score >= 35) return "A distracted session — and still useful information. Pick one small change for next time.";
  return "Rough session. Do not try to fix everything; start with one thing: phone away, screen up, or a shorter block.";
}
