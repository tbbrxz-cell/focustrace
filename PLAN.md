# FocusTrace — build plan and current status

Branch: `FOCUSTRACE` (standalone site at repo root, separate from `FOUNDIT`).
Status: **complete — `app.js` built, PWA shell, icons, Netlify config and README done. Ready to deploy.**

---

## 1. What FocusTrace is

A local-only study coach. The webcam is used to estimate attention from gaze, blinks, hand-to-face touches, fidgeting, posture and tab switches. It stores only numbers, event counts and session summaries in `localStorage`. No video, audio, account or upload.

Sessions are open-ended by default with optional 15/25/45/60-minute goals. A demo mode runs a scripted session with no camera so the summary and tips can be tested.

---

## 2. Built already

| File | State | What it does |
|---|---|---|
| `index.html` | Done | Five screens (Session, Insights, Tips, History, Settings), onboarding and privacy sheets, live stage, summary sheet. |
| `style.css` | Done | Charcoal / cream / lime design, responsive phone → laptop, score ring, metric tiles, timeline, tip cards, history, settings. |
| `tips.js` | Done | 160 distinct tips in 10 categories, each with matching tags. |
| `js/state.js` | Done | Helpers, formatting, storage keys, settings, weights, sensitivity thresholds, score colours. |
| `js/detector.js` | Done | Vendored MediaPipe loader, camera, face + hands + pose analysis, blink/gaze/drowsy/fidget/slouch/light signals, canvas overlay. |
| `js/coach.js` | Done | Session → signals → issues → ranked, category-diverse recommendations; aggregate issues; best time window. |
| `js/render.js` | Done | Renders tips, For You, filters, insights, week chart, issue list, history and the summary sheet. |
| `models/` | Done | Face (3.8 MB), hands (7.8 MB), pose lite (5.8 MB), all vendored. |
| `vendor/` | Done | MediaPipe `vision_bundle.mjs` + SIMD and no-SIMD WASM, all vendored. |

### Vendored paths

- `vendor/vision_bundle.mjs`
- `vendor/wasm/vision_wasm_internal.{js,wasm}`
- `vendor/wasm/vision_wasm_nosimd_internal.{js,wasm}`
- `models/face_landmarker.task`
- `models/hand_landmarker.task`
- `models/pose_landmarker_lite.task`

No CDN is required at runtime. First load is about 13 MB (runtime WASM + face model). Hands and posture load in the background after the session starts.

---

## 3. Orchestration: `app.js` (built)

`index.html` loads `<script type="module" src="./app.js"></script>`. Create `app.js` at the repo root. It should import the finished modules:

```js
import { $, $$, clamp, fmtClock, fmtDur, lsGet, loadSettings, saveSettings, loadSessions, saveSessions, K, LS, STATE_META, scoreColor, whenLabel } from "./js/state.js";
import { createDetector } from "./js/detector.js";
import { recommend, tipsFromSession, generalTips } from "./js/coach.js";
import { renderForYou, renderFilterChips, renderTipLibrary, renderInsights, renderHistory, renderSummary } from "./js/render.js";
```

### 3.1 Settings and session store

- `let settings = loadSettings();`
- `let sessions = loadSessions();`
- Apply settings to `#camSel`, `#sensSel`, `#qualSel`, `#breakSel`, `#soundChk`, `#mirrorChk`, `#overlayChk`, `#goalSel`.
- Every change writes back with `saveSettings(settings)`.
- Mirror toggles `.no-mirror` on `#cam` and `#overlay`.

### 3.2 Detector

```js
const detector = createDetector({
  video: $("#cam"),
  canvas: $("#overlay"),
  getSettings: () => settings,
  onStatus: (text) => { $("#modelState").textContent = text; }
});
```

- `await detector.loadFace()` before the first camera session.
- `await detector.openCamera(settings.cameraId)` then `detector.loadAux()` (fire and forget).
- `detector.reset()` at session start.
- Each frame: `const state = detector.analyse(now, dt)`.
- Live metrics/flags come from `detector.metrics` and `detector.flags`.

### 3.3 Session object

```js
{
  id, startedAt, endedAt, mode: "camera" | "demo",
  durationMs, scoreNum, scoreDen, score, liveScore,
  states: { focused:0, distracted:0, drowsy:0, away:0, tabaway:0 },
  streakMs, longestStreak,
  timeline: [], bucket: {}, bucketTotal: 0,
  metrics: { ...detector.metrics, tabAwayMs:0, tabSwitches:0, awayCount:0, pauses:0, breaks:0 },
  goalMin, prevState, lastBreakAt, lastMilestone, pausedAt
}
```

### 3.4 Frame loop and accounting

- `requestAnimationFrame` loop, target interval 80/120/200 ms by quality.
- Skip when `document.hidden`, `paused`, or video not ready.
- `dt = min(400, now - lastTickAt)`.
- `account(state, dt)`:
  - add `dt` to `durationMs`, `states[state]` and the 10-second bucket;
  - cumulative score: `scoreNum += weight * dt`, `scoreDen += dt`, weights from `WEIGHTS`;
  - rolling 60-second window for the live score;
  - focused streak / longest streak;
  - `awayCount++` on the transition into away;
  - slouch penalty of 10 points while focused and slouching;
  - break reminder every `settings.breakMin` minutes (toast + optional chime), increment `metrics.breaks`;
  - flush the bucket every 10 s into `timeline` as `{ t, state }`.
- Visibility handler: on hidden, record the time; on visible, add the gap to `durationMs`, `states.tabaway`, `metrics.tabAwayMs` and increment `tabSwitches`.

### 3.5 Camera lifecycle

- `startCamera()`: getUserMedia → `beginSession("camera")` → show live panel → `loadFace()` → start loop. Use a token so pressing End while models load cannot start the loop later.
- `pauseSession()`: cancel loop, stop camera tracks, set pill to Paused, show `#pausedBanner`, `#pauseBtn` becomes Resume, increment `metrics.pauses`.
- `resumeSession()`: reopen camera, reset `lastTickAt`, restart loop.
- `finishSession()`: stop loop and camera, flush bucket, compute duration/score/percentages (`gazeAwayPerHour`, `blinkRate`, `slouchPct`, `fidgetPct`, `multiFacePct`, `lowLightPct`, `tabAwayPct`), then call `buildIssues` and `recommend` from `coach.js` (exported) or use `recommend(s, 6)` directly, save `{ id, why }` tip references, unshift into `sessions`, cap at 100, save, `renderSummary(s)`, open `#summary`, reset to idle.
- Reject sessions under 2 seconds with a toast.

### 3.6 Demo mode

- `startDemo()`: no camera. Create a demo session, show the live panel, insert a `.demo-screen` placeholder into `#stage`, and run a scripted phase list:
  `focused 7s → distracted 3s → focused 8s → drowsy 2.5s → focused 7s → tabaway 2s → focused 6s → away 2s`.
- Increment blink/gaze/hand/yawn counts as the script runs.
- On finish, scale metrics to plausible values so the summary and tips are useful even after a short demo.
- Auto-finish at 60 seconds.

### 3.7 UI wiring

- Nav: `[data-view]` switches `.view.active`, updates `#nav` active state, calls `renderInsights(sessions)` / `renderHistory(sessions)` / `renderTipLibrary` as needed.
- `#startBtn` and `#demoBtn` → onboarding if `!localStorage.getItem(K.onboarded)`, else start.
- `#onboardStart`, `#onboardDemo`, `#onboardClose`, `#privacyBtn`, `#privacyDone`.
- `#pauseBtn`, `#stopBtn`, `#quickTipBtn`.
- `#sumAgain` (restart same mode), `#sumInsights`, `#sumClose`.
- Tips: `#tipSearch` input, `#tipFilters` delegated `[data-cat]`, re-render library; call `renderForYou(sessions)`.
- History: `#exportBtn` downloads JSON; `#clearHistoryBtn` confirms and wipes; delegated `[data-del]` deletes one session.
- Settings: `#camSel` (enumerate devices after permission), `#sensSel`, `#qualSel`, `#breakSel`, `#soundChk`, `#mirrorChk`, `#overlayChk`, `#resetSettingsBtn`, `#wipeBtn`.
- `#dataCount` and `#dataSize` from `sessions.length` and JSON byte length.
- Escape closes the top open `.sheet`; backdrop click closes.
- `window.__ft` test hook: `{ startDemo, stop: finishSession, sessions: () => sessions, showView, tipsCount: 160 }`.

### 3.8 Live UI values

- `#timer` = `fmtClock(durationMs)`.
- `#scoreVal` = rounded live score; `#scoreArc` stroke-dashoffset = `326.7 * (1 - score/100)`; colour by score.
- `#liveState` = `STATE_META[state].label` + class.
- Metric tiles: `#mGaze`, `#mEyes`, `#mHands`, `#mPosture`, `#mTab`, `#mLight` (update `b`, `em`, class).
- `#coachLine` changes with state; throttle to about 3 s.
- `#timeline` = last 10 minutes using `timelineHTML`-style segments.
- `#goalFill` = goal progress; `#liveBreak` = next break countdown.

---

## 4. Added after `app.js` (done)

- `manifest.webmanifest` (name FocusTrace, standalone, theme `#0d0f12`, icons).
- `icon.svg` + `icon-192.png` + `icon-512.png`.
- `sw.js`: shell cache (`index.html`, `style.css`, `app.js`, `tips.js`, `js/*.js`, manifest, icons) and immutable cache for `vendor/` and `models/`; versioned `ft-shell-v1`, `ft-assets-v1`.
- `netlify.toml`: publish root, no build, `application/wasm` for `.wasm`, long cache for `/models/*` and `/vendor/*`, no-cache for HTML/SW.
- `README.md`: how to run, privacy, staff-free, local-only, deployment.
- Update `index.html` if icon files are added.

---

## 5. Test checklist

1. `python -m http.server 8080` → open `http://localhost:8080/`.
2. No console errors on load; onboarding appears once.
3. Demo: live panel shows a timer and changing states, End → summary has score, timeline, states and 6 tips.
4. Tips tab: 160 tips, search and category filters, 6 For You cards.
5. Insights and History update after a saved session; delete and export work.
6. Settings persist across reload; mirror and overlay toggle correctly.
7. Camera session on a real device over HTTPS: permission prompt, face/hand/pose overlay, pause stops the camera, resume reopens it.
8. Phone width 360 px and tablet 768 px: no horizontal overflow; nav scrolls.
9. After the session ends, browser camera indicator goes off.

---

## 6. Design rules

- Three main colours only: charcoal `#0d0f12`, cream `#f2f3ee`, lime `#d4ff3f`.
- State colours (amber/purple/blue/red) only in small chips, bars and warnings.
- No gradients as decoration, no emoji icons, no stock-photo look.
- Honest labels: “likely”, “proxy”, never pretend to read thoughts.
