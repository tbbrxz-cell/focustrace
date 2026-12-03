/* FocusTrace orchestration: screens, session loop, accounting, demo and storage. */

import {
  $, $$, clamp, fmtClock, fmtDur, loadSettings, saveSettings,
  loadSessions, saveSessions, K, LS, WEIGHTS, STATE_META, scoreColor, whenLabel
} from "./js/state.js";
import { createDetector } from "./js/detector.js";
import { recommend, tipsFromSession, generalTips, buildIssues } from "./js/coach.js";
import {
  renderForYou, renderFilterChips, renderTipLibrary, renderInsights,
  renderHistory, renderSummary
} from "./js/render.js";
import { TIPS } from "./tips.js";

const QUALITY_MS = { best: 80, balanced: 120, saver: 200 };
const DEMO_PHASES = [
  { state: "focused", ms: 7000 },
  { state: "distracted", ms: 3000 },
  { state: "focused", ms: 8000 },
  { state: "drowsy", ms: 2500 },
  { state: "focused", ms: 7000 },
  { state: "tabaway", ms: 2000 },
  { state: "focused", ms: 6000 },
  { state: "away", ms: 2000 }
];
const DEMO_LIMIT = 60000;

const COACH_LINES = {
  focused: "Locked in. Keep the screen where it is and let the timer run.",
  distracted: "Your gaze is drifting. Bring your eyes back to the page — one line at a time.",
  drowsy: "Drowsy signs. Sit up, roll your shoulders and take a few slow breaths.",
  away: "You are away from the camera. The clock is still running — come back when you are ready.",
  tabaway: "You switched tabs. One tab, one task — come back to the work.",
  paused: "Paused. The camera and the timer are stopped.",
  starting: "Getting ready. Allow camera access and settle into frame."
};

const QUICK_TIP_CAT = {
  focused: "breaks",
  distracted: "focus",
  drowsy: "energy",
  away: "study",
  tabaway: "environment",
  paused: "breaks",
  starting: "focus"
};

let settings = loadSettings();
let sessions = loadSessions();

let session = null;
let lastMode = "camera";
let activeMetrics = null;
let activeFlags = null;

let running = false;
let starting = false;
let paused = false;
let rafId = 0;
let runToken = 0;
let lastTickAt = 0;
let lastFrameAt = 0;
let hiddenAt = 0;

let liveWindow = [];
let liveSumMs = 0;
let liveSumNum = 0;

let demoElapsed = 0;
let demoLastState = "focused";
let demoTimers = { blink: 0, gaze: 0 };
let demoMetrics = null;
let demoFlags = null;

let lastCoachState = "";
let lastCoachAt = 0;
let lastTilesAt = 0;
let lastTimelineAt = 0;
let lastStateUi = "starting";

let tipQuery = "";
let tipCat = "all";
let pendingAction = null;
let toastTimer = 0;
let audioCtx = null;

/* ───────── small helpers ───────── */

function toast(text, kind = "", ms = 5000) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = text;
  el.className = `toast${kind ? ` ${kind}` : ""}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, ms);
}

function chime() {
  if (!settings.sound) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const now = audioCtx.currentTime;
    [660, 880].forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      const at = now + i * 0.18;
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.linearRampToValueAtTime(0.07, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.38);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(at);
      osc.stop(at + 0.42);
    });
  } catch {
    /* sound is optional */
  }
}

function openSheet(el) {
  if (el) el.hidden = false;
}

function closeSheet(el) {
  if (el) el.hidden = true;
}

function closeAllSheets() {
  $$(".sheet").forEach((sheet) => {
    sheet.hidden = true;
  });
}

function applyMirror() {
  const off = !settings.mirror;
  $("#cam")?.classList.toggle("no-mirror", off);
  $("#overlay")?.classList.toggle("no-mirror", off);
}

function syncSettingsUI() {
  const camSel = $("#camSel");
  const sensSel = $("#sensSel");
  const qualSel = $("#qualSel");
  const breakSel = $("#breakSel");
  const soundChk = $("#soundChk");
  const mirrorChk = $("#mirrorChk");
  const overlayChk = $("#overlayChk");
  const goalSel = $("#goalSel");

  if (camSel) camSel.value = settings.cameraId || "";
  if (sensSel) sensSel.value = settings.sensitivity;
  if (qualSel) qualSel.value = settings.quality;
  if (breakSel) breakSel.value = String(settings.breakMin);
  if (soundChk) soundChk.checked = !!settings.sound;
  if (mirrorChk) mirrorChk.checked = !!settings.mirror;
  if (overlayChk) overlayChk.checked = !!settings.overlay;
  if (goalSel) goalSel.value = String(settings.goal);
  applyMirror();
}

function setModelState(text) {
  const el = $("#modelState");
  if (el && text) el.textContent = text;
}

function setStatePill(state) {
  const meta = STATE_META[state] || STATE_META.focused;
  const el = $("#liveState");
  if (!el) return;
  el.className = `pill ${meta.cls}`;
  el.textContent = meta.label;
  lastStateUi = state;
}

function metricSet(id, value, note, cls = "") {
  const el = $(id);
  if (!el) return;
  el.className = `metric${cls ? ` ${cls}` : ""}`;
  const b = el.querySelector("b");
  const em = el.querySelector("em");
  if (b) b.textContent = value;
  if (em) em.textContent = note;
}

function fmtBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function updateDataStats() {
  const count = $("#dataCount");
  const size = $("#dataSize");
  if (count) count.textContent = String(sessions.length);
  if (size) {
    try {
      const bytes = new TextEncoder().encode(JSON.stringify(sessions)).length;
      size.textContent = fmtBytes(bytes);
    } catch {
      size.textContent = "—";
    }
  }
}

/* ───────── detector ───────── */

const detector = createDetector({
  video: $("#cam"),
  canvas: $("#overlay"),
  getSettings: () => settings,
  onStatus: (text) => {
    if (session) setModelState(text);
  }
});

/* ───────── camera list ───────── */

async function refreshCameras() {
  const camSel = $("#camSel");
  if (!camSel || !navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === "videoinput");
    camSel.innerHTML = '<option value="">Default camera</option>';
    cams.forEach((device, index) => {
      const option = document.createElement("option");
      option.value = device.deviceId;
      option.textContent = device.label || `Camera ${index + 1}`;
      camSel.append(option);
    });
    camSel.value = cams.some((c) => c.deviceId === settings.cameraId) ? settings.cameraId : "";
    if (!camSel.value && settings.cameraId) {
      settings.cameraId = "";
      saveSettings(settings);
    }
  } catch {
    /* labels need permission; the default option still works */
  }
}

/* ───────── session lifecycle ───────── */

function freshDemoMetrics() {
  return {
    gazeAway: 0, handFace: 0, blinkCount: 0, yawnCount: 0,
    slouchMs: 0, fidgetMs: 0, multiFaceMs: 0, lowLightMs: 0, closedMs: 0,
    tabAwayMs: 0, tabSwitches: 0, awayCount: 0, pauses: 0, breaks: 0
  };
}

function freshDemoFlags() {
  return {
    faceVisible: true, lastFaceSeen: 0, gazeOff: false, headOff: false,
    drowsyNow: false, handNear: false, handsVisible: 0, fidgetNow: false,
    slouching: false, slouchScore: 0, lowLight: false, lightLevel: 132,
    multiFace: false, lastState: "focused"
  };
}

function addDemoScreen() {
  removeDemoScreen();
  const stage = $("#stage");
  if (!stage) return;
  const panel = document.createElement("div");
  panel.className = "demo-screen";
  panel.innerHTML = `
    <div class="demo-screen-inner">
      <span>Demo mode</span>
      <b>Simulated study session</b>
      <p>No camera is used. The timer, states and summary are real; the signals are scripted so you can test the coach.</p>
    </div>`;
  stage.prepend(panel);
}

function removeDemoScreen() {
  $$(".demo-screen").forEach((el) => el.remove());
}

function showLivePanel(mode) {
  const idle = $("#idlePanel");
  const live = $("#livePanel");
  if (idle) idle.hidden = true;
  if (live) live.hidden = false;
  const stage = $("#stage");
  if (stage) stage.classList.toggle("demo-mode", mode === "demo");
  if (mode === "demo") addDemoScreen();
  else removeDemoScreen();

  const banner = $("#pausedBanner");
  if (banner) banner.hidden = true;
  const pauseBtn = $("#pauseBtn");
  if (pauseBtn) pauseBtn.textContent = "Pause";
  const hint = $("#camHint");
  if (hint) hint.textContent = mode === "demo" ? "No camera in demo mode" : "Local processing only";

  const timer = $("#timer");
  if (timer) timer.textContent = "00:00";
  const scoreVal = $("#scoreVal");
  if (scoreVal) scoreVal.textContent = "--";
  const arc = $("#scoreArc");
  if (arc) {
    arc.style.strokeDashoffset = "326.7";
    arc.setAttribute("stroke", "#d4ff3f");
  }
  const timeline = $("#timeline");
  if (timeline) timeline.innerHTML = "";
  const goalFill = $("#goalFill");
  if (goalFill) goalFill.style.width = "0%";
  setStatePill(mode === "demo" ? "focused" : "starting");
  setModelState(mode === "demo" ? "Demo mode · no camera" : "Requesting camera…");
}

function beginSession(mode) {
  if (mode === "camera") detector.reset();

  const metrics = mode === "demo" ? demoMetrics : detector.metrics;
  metrics.tabAwayMs = 0;
  metrics.tabSwitches = 0;
  metrics.awayCount = 0;
  metrics.pauses = 0;
  metrics.breaks = 0;
  activeMetrics = metrics;
  activeFlags = mode === "demo" ? demoFlags : detector.flags;

  liveWindow = [];
  liveSumMs = 0;
  liveSumNum = 0;

  const id =
    globalThis.crypto?.randomUUID?.() ||
    `ft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  session = {
    id,
    startedAt: new Date().toISOString(),
    endedAt: null,
    mode,
    durationMs: 0,
    scoreNum: 0,
    scoreDen: 0,
    score: 0,
    liveScore: 0,
    states: { focused: 0, distracted: 0, drowsy: 0, away: 0, tabaway: 0 },
    streakMs: 0,
    longestStreak: 0,
    timeline: [],
    bucket: {},
    bucketTotal: 0,
    metrics,
    goalMin: Number(settings.goal) || 0,
    prevState: "focused",
    lastBreakAt: 0,
    lastMilestone: 0,
    pausedAt: 0
  };

  lastCoachState = "";
  lastCoachAt = 0;
  lastTilesAt = 0;
  lastTimelineAt = 0;
}

function resetToIdle() {
  running = false;
  starting = false;
  paused = false;
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  detector.closeCamera();
  session = null;

  const live = $("#livePanel");
  const idle = $("#idlePanel");
  if (live) live.hidden = true;
  if (idle) idle.hidden = false;
  const banner = $("#pausedBanner");
  if (banner) banner.hidden = true;
  const pauseBtn = $("#pauseBtn");
  if (pauseBtn) pauseBtn.textContent = "Pause";
  const stage = $("#stage");
  if (stage) stage.classList.remove("demo-mode");
  removeDemoScreen();

  const hint = $("#camHint");
  if (hint) hint.textContent = "";
  const timer = $("#timer");
  if (timer) timer.textContent = "00:00";
  const scoreVal = $("#scoreVal");
  if (scoreVal) scoreVal.textContent = "--";
  const arc = $("#scoreArc");
  if (arc) arc.style.strokeDashoffset = "326.7";
  const timeline = $("#timeline");
  if (timeline) timeline.innerHTML = "";
  const goalFill = $("#goalFill");
  if (goalFill) goalFill.style.width = "0%";
  setModelState("Ready when you are.");
}

function cameraErrorMessage(err) {
  if (err?.name === "NotAllowedError" || err?.name === "SecurityError") {
    return "Camera access was blocked. Allow it in the address bar, or try the demo instead.";
  }
  if (err?.name === "NotFoundError" || err?.name === "OverconstrainedError") {
    return "No usable camera was found. Try the demo instead.";
  }
  if (err?.name === "NotReadableError") {
    return "The camera is busy in another app. Close it and try again.";
  }
  return "The camera could not start. Check permissions or try the demo.";
}

async function startCamera() {
  if (starting || session) return;
  closeAllSheets();
  const token = ++runToken;
  starting = true;
  lastMode = "camera";
  showLivePanel("camera");
  setStatePill("starting");
  setModelState("Requesting camera…");

  try {
    await detector.openCamera(settings.cameraId);
    if (token !== runToken) {
      detector.closeCamera();
      return;
    }

    beginSession("camera");
    refreshCameras();

    setModelState("Loading vision engine…");
    await detector.loadFace();
    if (token !== runToken) {
      detector.closeCamera();
      return;
    }

    detector.loadAux();
    if (!session) return;

    starting = false;
    paused = false;
    running = true;
    lastTickAt = performance.now();
    lastFrameAt = 0;
    setModelState(detector.statusText);
    updateLiveUI(performance.now(), "focused");
    rafId = requestAnimationFrame(frame);
    toast("Camera is on. Frames are analysed here and never uploaded.", "", 4200);
  } catch (err) {
    console.warn("[FocusTrace] camera start failed", err);
    if (token !== runToken) return;
    starting = false;
    resetToIdle();
    toast(cameraErrorMessage(err), "warn", 8000);
  }
}

function pauseSession() {
  if (!session || !running || paused) return;
  runToken++;
  running = false;
  paused = true;
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  if (session.mode === "camera") detector.closeCamera();
  session.metrics.pauses = (session.metrics.pauses || 0) + 1;
  session.pausedAt = performance.now();

  setStatePill("paused");
  const banner = $("#pausedBanner");
  if (banner) banner.hidden = false;
  const pauseBtn = $("#pauseBtn");
  if (pauseBtn) pauseBtn.textContent = "Resume";
  setModelState(session.mode === "demo" ? "Demo paused" : "Camera stopped");
  toast("Paused. The camera and the timer are stopped.", "", 3800);
}

async function resumeSession() {
  if (!session || !paused) return;
  const token = ++runToken;
  setModelState("Reopening camera…");
  setStatePill("starting");

  if (session.mode === "demo") {
    paused = false;
    const banner = $("#pausedBanner");
    if (banner) banner.hidden = true;
    const pauseBtn = $("#pauseBtn");
    if (pauseBtn) pauseBtn.textContent = "Pause";
    setModelState("Demo mode · no camera");
    running = true;
    lastTickAt = performance.now();
    lastFrameAt = 0;
    rafId = requestAnimationFrame(demoFrame);
    return;
  }

  try {
    await detector.openCamera(settings.cameraId);
    if (token !== runToken) {
      detector.closeCamera();
      return;
    }
    if (!detector.faceReady) {
      setModelState("Loading vision engine…");
      await detector.loadFace();
      if (token !== runToken) return;
    }

    paused = false;
    running = true;
    lastTickAt = performance.now();
    lastFrameAt = 0;
    const banner = $("#pausedBanner");
    if (banner) banner.hidden = true;
    const pauseBtn = $("#pauseBtn");
    if (pauseBtn) pauseBtn.textContent = "Pause";
    setModelState(detector.statusText);
    rafId = requestAnimationFrame(frame);
  } catch (err) {
    console.warn("[FocusTrace] resume failed", err);
    toast(cameraErrorMessage(err), "warn", 8000);
    setModelState("Camera stopped");
    setStatePill("paused");
  }
}

function dominantBucket(bucket) {
  let best = "focused";
  let bestMs = -1;
  for (const [state, ms] of Object.entries(bucket || {})) {
    if (ms > bestMs) {
      bestMs = ms;
      best = state;
    }
  }
  return bestMs >= 0 ? best : session?.prevState || "focused";
}

function flushBucket() {
  if (!session || session.bucketTotal < 1) return;
  session.timeline.push({ t: Math.round(session.durationMs), state: dominantBucket(session.bucket) });
  session.bucket = {};
  session.bucketTotal = 0;
}

function account(state, dt) {
  if (!session || !dt) return;
  const m = session.metrics;

  /* Keep short states visible in the timeline by closing a meaningful block on a state change. */
  if (state !== session.prevState && session.bucketTotal >= 1000) flushBucket();

  session.durationMs += dt;
  session.states[state] = (session.states[state] || 0) + dt;

  session.bucket[state] = (session.bucket[state] || 0) + dt;
  session.bucketTotal += dt;

  const base = WEIGHTS[state] ?? 0;
  const penalty = state === "focused" && activeFlags?.slouching ? 10 : 0;
  const effective = base - penalty;

  session.scoreNum += effective * dt;
  session.scoreDen += dt;

  const now = performance.now();
  liveWindow.push({ t: now, ms: dt, num: effective * dt });
  liveSumMs += dt;
  liveSumNum += effective * dt;
  const cutoff = now - 60000;
  while (liveWindow.length && liveWindow[0].t < cutoff) {
    const first = liveWindow.shift();
    liveSumMs -= first.ms;
    liveSumNum -= first.num;
  }
  session.liveScore = clamp(liveSumNum / Math.max(1, liveSumMs), 0, 100);

  if (state === "focused") {
    session.streakMs += dt;
    if (session.streakMs > session.longestStreak) session.longestStreak = session.streakMs;
  } else if (state !== "paused") {
    session.streakMs = 0;
  }

  if (state === "away" && session.prevState !== "away") {
    m.awayCount = (m.awayCount || 0) + 1;
  }
  if (state === "tabaway") {
    m.tabAwayMs = (m.tabAwayMs || 0) + dt;
    if (session.prevState !== "tabaway") m.tabSwitches = (m.tabSwitches || 0) + 1;
  }

  if (settings.breakMin > 0) {
    const gap = session.durationMs - session.lastBreakAt;
    if (gap >= settings.breakMin * 60000) {
      session.lastBreakAt = session.durationMs;
      m.breaks = (m.breaks || 0) + 1;
      toast(
        `Break time — ${settings.breakMin} minutes in. Stand up, look far away and reset for a minute.`,
        "",
        6500
      );
      chime();
    }
  }

  if (session.goalMin > 0 && session.lastMilestone < 1 && session.durationMs >= session.goalMin * 60000) {
    session.lastMilestone = 1;
    toast(`Goal reached — ${session.goalMin} minutes. Keep going, or end when you are ready.`, "", 6000);
  }

  session.prevState = state;
  if (session.bucketTotal >= 10000) flushBucket();
}

function liveTimelineHTML(s) {
  if (!s || s.durationMs < 500) return "";
  const duration = s.durationMs;
  const start = Math.max(0, duration - 600000);
  const parts = [];
  let prev = start;

  for (const entry of s.timeline) {
    const end = Math.min(duration, Math.max(prev, entry.t || 0));
    if (end > prev) parts.push({ state: entry.state, ms: end - prev });
    prev = end;
  }
  if (s.bucketTotal > 0) {
    parts.push({ state: dominantBucket(s.bucket), ms: s.bucketTotal });
  }

  const merged = [];
  for (const part of parts) {
    const last = merged[merged.length - 1];
    if (last && last.state === part.state) last.ms += part.ms;
    else merged.push({ ...part });
  }
  if (!merged.length) return "";

  const total = merged.reduce((sum, p) => sum + p.ms, 0) || 1;
  return merged
    .map((part) => {
      const cls = { focused: "focus", distracted: "dist", drowsy: "drowsy", away: "away", tabaway: "tab" }[part.state] || "focus";
      return `<i class="s-${cls}" style="width:${((part.ms / total) * 100).toFixed(2)}%"></i>`;
    })
    .join("");
}

function updateBreakLabel() {
  const el = $("#liveBreak");
  if (!el) return;
  if (!session) {
    el.textContent = "Break reminder paused";
    return;
  }
  if (!settings.breakMin) {
    el.textContent = "Break reminders off";
    return;
  }
  const left = Math.max(0, settings.breakMin * 60000 - (session.durationMs - session.lastBreakAt));
  el.textContent = `Break reminder in ${fmtClock(left)}`;
}

function updateLiveUI(now, state) {
  if (!session) return;
  const m = session.metrics;
  const flags = activeFlags || {};

  const timer = $("#timer");
  if (timer) timer.textContent = fmtClock(session.durationMs);

  const score = clamp(Math.round(session.liveScore || 0), 0, 100);
  const scoreVal = $("#scoreVal");
  if (scoreVal) {
    scoreVal.textContent = String(score);
    scoreVal.style.color = scoreColor(score);
  }
  const arc = $("#scoreArc");
  if (arc) {
    arc.style.strokeDashoffset = String(326.7 * (1 - score / 100));
    arc.setAttribute("stroke", scoreColor(score));
  }

  if (state !== lastStateUi) {
    setStatePill(state);
    lastTimelineAt = 0;
  }

  if (state !== lastCoachState || now - lastCoachAt > 3000) {
    const coach = $("#coachLine");
    if (coach) coach.textContent = COACH_LINES[state] || COACH_LINES.focused;
    lastCoachState = state;
    lastCoachAt = now;
  }

  if (now - lastTilesAt > 450) {
    lastTilesAt = now;
    const mins = session.durationMs / 60000;
    const slouchPct = Math.round(((m.slouchMs || 0) / Math.max(1, session.durationMs)) * 100);
    const rate = mins > 0.1 ? Math.round((m.blinkCount || 0) / mins) : 0;

    if (!flags.faceVisible) {
      metricSet("#mGaze", "No face", `${m.gazeAway || 0} look-aways`, "warn");
    } else if (flags.gazeOff || flags.headOff) {
      metricSet("#mGaze", "Off screen", `${m.gazeAway || 0} look-aways`, "warn");
    } else {
      metricSet("#mGaze", "On screen", `${m.gazeAway || 0} look-aways`, "good");
    }

    if (mins < 0.25) {
      metricSet("#mEyes", "—", "measuring");
    } else if (flags.drowsyNow) {
      metricSet("#mEyes", "Drowsy", `${Math.round(rate)} blinks/min`, "bad");
    } else if (rate < 12) {
      metricSet("#mEyes", `${rate}/min`, "below normal", "warn");
    } else {
      metricSet("#mEyes", `${rate}/min`, `${m.blinkCount || 0} blinks`, "good");
    }

    if (flags.handNear) {
      metricSet("#mHands", "Near face", `${m.handFace || 0} to face`, "bad");
    } else if ((flags.handsVisible || 0) > 0) {
      metricSet("#mHands", `${flags.handsVisible} seen`, `${m.handFace || 0} to face`, "warn");
    } else {
      metricSet("#mHands", "Clear", `${m.handFace || 0} to face`, "good");
    }

    if (flags.slouching) {
      metricSet("#mPosture", "Slouching", `${slouchPct}% of time`, "warn");
    } else {
      metricSet("#mPosture", "Upright", `${slouchPct}% of time`, "good");
    }

    if (document.hidden || state === "tabaway") {
      metricSet("#mTab", "Hidden", `${m.tabSwitches || 0} switches`, "warn");
    } else {
      metricSet("#mTab", "Visible", `${m.tabSwitches || 0} switches`, "good");
    }

    if (flags.lowLight) {
      metricSet("#mLight", "Dim", `${Math.round(flags.lightLevel || 0)}/255`, "warn");
    } else {
      metricSet("#mLight", "Bright", `${Math.round(flags.lightLevel || 128)}/255`, "good");
    }
  }

  const goal = session.goalMin;
  const fill = $("#goalFill");
  const caption = $("#goalCaption");
  if (goal > 0) {
    const pct = clamp((session.durationMs / (goal * 60000)) * 100, 0, 100);
    if (fill) fill.style.width = `${pct.toFixed(1)}%`;
    if (caption) {
      caption.textContent =
        session.durationMs >= goal * 60000
          ? `Goal reached — ${goal} minutes. Finish when you are ready.`
          : `${fmtClock(goal * 60000 - session.durationMs)} left of ${goal} min goal`;
    }
  } else {
    if (fill) fill.style.width = "0%";
    if (caption) caption.textContent = "Open-ended session";
  }

  if (!lastTimelineAt || now - lastTimelineAt > 1000) {
    lastTimelineAt = now;
    const timeline = $("#timeline");
    if (timeline) timeline.innerHTML = liveTimelineHTML(session);
    updateBreakLabel();
  }

  lastStateUi = state;
}

function frame(now) {
  if (!running || !session || session.mode !== "camera") return;
  rafId = requestAnimationFrame(frame);

  const interval = QUALITY_MS[settings.quality] || QUALITY_MS.balanced;
  if (now - lastFrameAt < interval) return;
  lastFrameAt = now;

  if (document.hidden || paused) {
    lastTickAt = now;
    return;
  }

  const video = $("#cam");
  if (!video || video.readyState < 2) {
    lastTickAt = now;
    return;
  }

  const dt = Math.min(400, Math.max(0, now - lastTickAt));
  lastTickAt = now;

  let state = "focused";
  try {
    state = detector.analyse(now, dt);
  } catch (err) {
    console.warn("[FocusTrace] frame analysis skipped", err);
    return;
  }

  account(state, dt);
  updateLiveUI(now, state);
}

function scaleDemoMetrics(s) {
  const d = s.durationMs;
  const mins = d / 60000;
  const m = s.metrics;
  m.blinkCount = Math.max(m.blinkCount || 0, Math.round(mins * 16));
  m.gazeAway = Math.max(m.gazeAway || 0, 6);
  m.handFace = Math.max(m.handFace || 0, 2);
  m.yawnCount = Math.max(m.yawnCount || 0, 2);
  m.slouchMs = Math.max(m.slouchMs || 0, d * 0.24);
  m.fidgetMs = Math.max(m.fidgetMs || 0, d * 0.2);
  m.tabAwayMs = Math.max(m.tabAwayMs || 0, s.states.tabaway || 0, d * 0.04);
  m.lowLightMs = Math.max(m.lowLightMs || 0, d * 0.16);
  m.multiFaceMs = 0;
  m.breaks = m.breaks || 0;
  m.pauses = m.pauses || 0;
}

function finishSession() {
  if (!session) {
    if (starting) {
      runToken++;
      starting = false;
      resetToIdle();
      toast("Session cancelled.");
    }
    return;
  }
  const mode = session.mode;
  lastMode = mode;

  runToken++;
  starting = false;
  paused = false;
  running = false;
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  detector.closeCamera();

  if (session.bucketTotal > 0) flushBucket();

  const s = session;
  const duration = s.durationMs;

  if (duration < 2000) {
    resetToIdle();
    toast("That session was too short to save. Aim for at least a minute.", "warn", 6000);
    return;
  }

  if (s.mode === "demo") scaleDemoMetrics(s);

  s.endedAt = new Date().toISOString();
  s.score = clamp(Math.round(s.scoreNum / Math.max(1, s.scoreDen)), 0, 100);
  s.liveScore = s.score;
  s.states = { ...s.states };
  s.timeline = s.timeline.map((entry) => ({ ...entry }));
  s.metrics = { ...s.metrics };

  const m = s.metrics;
  const d = Math.max(1, s.durationMs);
  const pct = (ms) => clamp((ms / d) * 100, 0, 100);
  m.slouchPct = Math.round(pct(m.slouchMs || 0));
  m.fidgetPct = Math.round(pct(m.fidgetMs || 0));
  m.tabAwayPct = Math.round(pct(m.tabAwayMs || 0));
  m.multiFacePct = Math.round(pct(m.multiFaceMs || 0));
  m.lowLightPct = Math.round(pct(m.lowLightMs || 0));

  const mins = d / 60000;
  s.gazeAwayPerHour = Math.round((m.gazeAway || 0) / Math.max(0.1, mins / 60));
  s.blinkRate = Math.round(((m.blinkCount || 0) / Math.max(0.1, mins)) * 10) / 10;

  s.issues = buildIssues(s);
  const picks = recommend(s, 6);
  s.tips = picks.map((tip) => ({ id: tip.id, why: tip.why || "" }));

  sessions.unshift(s);
  if (sessions.length > 100) sessions = sessions.slice(0, 100);
  saveSessions(sessions);

  resetToIdle();
  renderSummary(s);
  openSheet($("#summary"));
  renderForYou(sessions);
  renderHistory(sessions);
  renderInsights(sessions);
  updateDataStats();

  toast(`Session saved — ${s.score}/100. ${whenLabel(s.startedAt)}.`, "", 4200);
}

/* ───────── demo ───────── */

function demoStateAt(elapsed) {
  let t = 0;
  for (const phase of DEMO_PHASES) {
    t += phase.ms;
    if (elapsed < t) return phase.state;
  }
  return DEMO_PHASES[DEMO_PHASES.length - 1].state;
}

function updateDemoSignals(state, dt) {
  const m = demoMetrics;
  const f = demoFlags;
  if (!m || !f) return;

  if (state !== demoLastState) {
    if (state === "drowsy") m.yawnCount = (m.yawnCount || 0) + 1;
    if (state === "distracted") m.handFace = (m.handFace || 0) + 1;
    demoLastState = state;
  }

  const blinkEvery = state === "drowsy" ? 4200 : state === "focused" ? 2600 : 3100;
  demoTimers.blink += dt;
  while (demoTimers.blink >= blinkEvery) {
    demoTimers.blink -= blinkEvery;
    m.blinkCount = (m.blinkCount || 0) + 1;
  }

  if (state === "distracted") {
    demoTimers.gaze += dt;
    if (demoTimers.gaze >= 1600) {
      demoTimers.gaze = 0;
      m.gazeAway = (m.gazeAway || 0) + 1;
    }
  } else {
    demoTimers.gaze = 0;
  }

  if (state === "focused") {
    m.slouchMs = (m.slouchMs || 0) + dt * 0.22;
    m.fidgetMs = (m.fidgetMs || 0) + dt * 0.1;
  } else if (state === "distracted") {
    m.fidgetMs = (m.fidgetMs || 0) + dt * 0.5;
    m.closedMs = (m.closedMs || 0) + dt * 0.1;
  } else if (state === "drowsy") {
    m.slouchMs = (m.slouchMs || 0) + dt * 0.8;
    m.closedMs = (m.closedMs || 0) + dt * 0.7;
  }

  f.faceVisible = state !== "away";
  f.gazeOff = state === "distracted";
  f.headOff = state === "distracted";
  f.handNear = state === "distracted";
  f.handsVisible = state === "distracted" ? 2 : 0;
  f.fidgetNow = state === "distracted";
  f.drowsyNow = state === "drowsy";
  f.slouching = state === "drowsy" || (state === "focused" && demoElapsed > 21000 && demoElapsed < 27500);
  f.slouchScore = f.slouching ? 2 : 0;
  f.lowLight = false;
  f.lightLevel = 132;
  f.multiFace = false;
  f.lastFaceSeen = performance.now();
  f.lastState = state;
}

function demoFrame(now) {
  if (!running || !session || session.mode !== "demo") return;
  rafId = requestAnimationFrame(demoFrame);
  if (now - lastFrameAt < 120) return;

  const dt = Math.min(400, Math.max(0, now - lastTickAt));
  lastFrameAt = now;
  lastTickAt = now;
  if (document.hidden || paused) return;

  demoElapsed += dt;
  const scriptMs = DEMO_PHASES.reduce((sum, phase) => sum + phase.ms, 0);
  if (demoElapsed >= Math.min(DEMO_LIMIT, scriptMs)) {
    finishSession();
    return;
  }

  const state = demoStateAt(demoElapsed);
  updateDemoSignals(state, dt);
  account(state, dt);
  updateLiveUI(now, state);
}

function startDemo() {
  if (starting || session) return;
  closeAllSheets();
  runToken++;
  lastMode = "demo";

  demoMetrics = freshDemoMetrics();
  demoFlags = freshDemoFlags();
  demoTimers = { blink: 0, gaze: 0 };
  demoElapsed = 0;
  demoLastState = "focused";

  showLivePanel("demo");
  beginSession("demo");
  setModelState("Demo mode · no camera");

  paused = false;
  running = true;
  lastTickAt = performance.now();
  lastFrameAt = 0;
  updateLiveUI(performance.now(), "focused");
  rafId = requestAnimationFrame(demoFrame);
}

/* ───────── screens ───────── */

function showView(name) {
  const target = $(`#view-${name}`);
  if (!target) return;
  $$(".view").forEach((view) => view.classList.toggle("active", view === target));
  $$("#nav [data-view]").forEach((btn) => {
    const active = btn.dataset.view === name;
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });

  if (name === "insights") renderInsights(sessions);
  if (name === "history") renderHistory(sessions);
  if (name === "tips") {
    renderForYou(sessions);
    renderTipLibrary(tipQuery, tipCat);
  }
  if (name === "settings") {
    syncSettingsUI();
    updateDataStats();
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function afterDataChange() {
  saveSessions(sessions);
  renderHistory(sessions);
  renderInsights(sessions);
  renderForYou(sessions);
  updateDataStats();
}

function exportSessions() {
  const payload = {
    app: "FocusTrace",
    exportedAt: new Date().toISOString(),
    sessions
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 10);
  link.href = url;
  link.download = `focustrace-sessions-${stamp}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Exported ${sessions.length} session${sessions.length === 1 ? "" : "s"}.`);
}

function clearAllSessions() {
  if (!sessions.length) {
    toast("There is nothing to clear.");
    return;
  }
  if (!confirm(`Delete all ${sessions.length} saved sessions? This cannot be undone.`)) return;
  sessions = [];
  afterDataChange();
  toast("All session data deleted.");
}

/* ───────── visibility (tab away) ───────── */

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = performance.now();
    return;
  }
  if (!hiddenAt || !session || !running || paused) {
    hiddenAt = 0;
    return;
  }

  const gap = Math.max(0, performance.now() - hiddenAt);
  hiddenAt = 0;
  if (gap < 50) return;

  if (session.mode === "demo") {
    lastTickAt = performance.now();
    return;
  }

  const state = session.states;
  state.tabaway += gap;
  session.durationMs += gap;
  session.bucket.tabaway = (session.bucket.tabaway || 0) + gap;
  session.bucketTotal += gap;
  session.scoreDen += gap;
  session.metrics.tabAwayMs = (session.metrics.tabAwayMs || 0) + gap;
  session.metrics.tabSwitches = (session.metrics.tabSwitches || 0) + 1;
  session.streakMs = 0;
  session.prevState = "tabaway";
  if (session.bucketTotal >= 10000) flushBucket();

  lastTickAt = performance.now();
  toast(`Away from the tab for ${fmtDur(gap)} — counted as tab-away time.`, "", 3800);
});

/* ───────── wiring ───────── */

function wireAppbar() {
  const appbar = $("#appbar");
  const tabs = $("#nav");
  if (!appbar) return;
  let queued = false;
  const sync = () => {
    appbar.classList.toggle("is-scrolled", window.scrollY > 6);
    if (tabs) tabs.classList.toggle("is-overflowing", tabs.scrollWidth > tabs.clientWidth + 2);
    queued = false;
  };
  window.addEventListener(
    "scroll",
    () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(sync);
    },
    { passive: true }
  );
  window.addEventListener("resize", sync, { passive: true });
  sync();
}

function boot() {
  wireAppbar();
  syncSettingsUI();
  renderFilterChips(tipCat);
  renderTipLibrary(tipQuery, tipCat);
  renderForYou(sessions);
  renderInsights(sessions);
  renderHistory(sessions);
  updateDataStats();
  updateBreakLabel();

  if (!localStorage.getItem(K.onboarded)) {
    setTimeout(() => {
      if (!session) openSheet($("#onboard"));
    }, 450);
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch((err) => {
      console.warn("[FocusTrace] service worker registration failed", err);
    });
  }
}

/* nav (also catches the brand button) */
document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-view]");
  if (!button) return;
  event.preventDefault();
  showView(button.dataset.view);
});

/* start / demo / onboarding */
$("#startBtn")?.addEventListener("click", () => {
  if (localStorage.getItem(K.onboarded)) {
    startCamera();
  } else {
    pendingAction = startCamera;
    openSheet($("#onboard"));
  }
});

$("#demoBtn")?.addEventListener("click", () => {
  if (localStorage.getItem(K.onboarded)) {
    startDemo();
  } else {
    pendingAction = startDemo;
    openSheet($("#onboard"));
  }
});

$("#onboardStart")?.addEventListener("click", () => {
  localStorage.setItem(K.onboarded, "1");
  closeSheet($("#onboard"));
  const action = pendingAction;
  pendingAction = null;
  (action || startCamera)();
});

$("#onboardDemo")?.addEventListener("click", () => {
  localStorage.setItem(K.onboarded, "1");
  closeSheet($("#onboard"));
  pendingAction = null;
  startDemo();
});

$("#onboardClose")?.addEventListener("click", () => {
  pendingAction = null;
  closeSheet($("#onboard"));
});

$("#privacyBtn")?.addEventListener("click", () => openSheet($("#privacy")));
$("#privacyClose")?.addEventListener("click", () => closeSheet($("#privacy")));
$("#privacyDone")?.addEventListener("click", () => closeSheet($("#privacy")));

/* live controls */
$("#pauseBtn")?.addEventListener("click", () => {
  if (!session) return;
  if (paused) resumeSession();
  else pauseSession();
});
$("#stopBtn")?.addEventListener("click", () => finishSession());

$("#quickTipBtn")?.addEventListener("click", () => {
  const category = QUICK_TIP_CAT[lastStateUi] || "focus";
  const pool = TIPS.filter((tip) => tip.cat === category);
  const tip = pool[Math.floor(Math.random() * pool.length)] || generalTips(1)[0];
  if (!tip) return;
  toast(`${tip.title} — ${tip.body}`, "", 9000);
});

/* summary */
$("#sumAgain")?.addEventListener("click", () => {
  closeSheet($("#summary"));
  if (lastMode === "demo") startDemo();
  else startCamera();
});
$("#sumInsights")?.addEventListener("click", () => {
  closeSheet($("#summary"));
  showView("insights");
});
$("#sumClose")?.addEventListener("click", () => closeSheet($("#summary")));

/* tips */
$("#tipSearch")?.addEventListener("input", (event) => {
  tipQuery = event.target.value || "";
  renderTipLibrary(tipQuery, tipCat);
});

$("#tipFilters")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-cat]");
  if (!button) return;
  tipCat = button.dataset.cat;
  renderFilterChips(tipCat);
  renderTipLibrary(tipQuery, tipCat);
});

/* history */
$("#exportBtn")?.addEventListener("click", exportSessions);
$("#clearHistoryBtn")?.addEventListener("click", clearAllSessions);
$("#historyList")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-del]");
  if (!button) return;
  const id = button.dataset.del;
  if (!confirm("Delete this session? This cannot be undone.")) return;
  sessions = sessions.filter((s) => s.id !== id);
  afterDataChange();
  toast("Session deleted.");
});

/* settings */
$("#camSel")?.addEventListener("change", (event) => {
  settings.cameraId = event.target.value;
  saveSettings(settings);
});
$("#sensSel")?.addEventListener("change", (event) => {
  settings.sensitivity = event.target.value;
  saveSettings(settings);
});
$("#qualSel")?.addEventListener("change", (event) => {
  settings.quality = event.target.value;
  saveSettings(settings);
});
$("#breakSel")?.addEventListener("change", (event) => {
  settings.breakMin = Number(event.target.value) || 0;
  saveSettings(settings);
  updateBreakLabel();
});
$("#soundChk")?.addEventListener("change", (event) => {
  settings.sound = event.target.checked;
  saveSettings(settings);
  if (settings.sound) chime();
});
$("#mirrorChk")?.addEventListener("change", (event) => {
  settings.mirror = event.target.checked;
  saveSettings(settings);
  applyMirror();
});
$("#overlayChk")?.addEventListener("change", (event) => {
  settings.overlay = event.target.checked;
  saveSettings(settings);
  if (!settings.overlay) detector.drawOverlay();
});
$("#goalSel")?.addEventListener("change", (event) => {
  settings.goal = Number(event.target.value) || 0;
  saveSettings(settings);
  if (session) session.goalMin = settings.goal;
  if (session) updateLiveUI(performance.now(), lastStateUi);
});
$("#resetSettingsBtn")?.addEventListener("click", () => {
  if (!confirm("Reset all settings to their defaults?")) return;
  LS.del(K.settings);
  settings = loadSettings();
  syncSettingsUI();
  updateBreakLabel();
  toast("Settings reset to defaults.");
});
$("#wipeBtn")?.addEventListener("click", clearAllSessions);

/* sheets: escape and backdrop */
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const open = $$(".sheet").filter((sheet) => !sheet.hidden).pop();
  if (open) closeSheet(open);
});

$$(".sheet").forEach((sheet) => {
  sheet.addEventListener("click", (event) => {
    if (event.target === sheet) closeSheet(sheet);
  });
});

/* stop the camera if the page is actually unloaded */
window.addEventListener("pagehide", () => {
  detector.closeCamera();
});

/* test hook */
window.__ft = {
  startDemo,
  stop: finishSession,
  sessions: () => sessions,
  showView,
  tipsCount: 160
};

boot();
