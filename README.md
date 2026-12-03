# FocusTrace

A private, on-device study coach. FocusTrace uses the webcam to estimate gaze, blinks, hand-to-face touches, fidgeting, posture and tab switches, then recommends practical tips from a library of 160. Nothing is uploaded, and no video or audio is stored.

Standalone site at the repository root, built from the `FOCUSTRACE` branch. This copy is published at <https://github.com/tbbrxz-cell/focustrace>.

## Run locally

The app is static: no build step and no dependencies.

```powershell
python -m http.server 8080
```

Open http://localhost:8080/ . Camera access needs `localhost` or HTTPS, so `file://` will not work for the live session. The demo works without a camera.

## What is here

- `index.html`, `style.css` — five-screen app shell (Session, Insights, Tips, History, Settings) and responsive design
- `app.js` — orchestration: session loop, scoring, camera lifecycle, demo, storage and UI wiring
- `tips.js` — 160 tagged tips in 10 categories
- `js/state.js` — storage, settings, scoring constants and helpers
- `js/detector.js` — vendored MediaPipe face/hand/pose pipeline and canvas overlay
- `js/coach.js` — signals, issues and recommendation engine
- `js/render.js` — tips, insights, history and summary rendering
- `models/`, `vendor/` — local MediaPipe models and WASM (no CDN)
- `manifest.webmanifest`, `sw.js`, `icon.svg`, `icon-192.png`, `icon-512.png` — installable PWA
- `netlify.toml` — static deploy config, WASM MIME type and cache headers

First camera load downloads about 13 MB (runtime WASM + face model) from the same origin. Hands and posture load in the background after the session starts. Everything is then cached for offline reuse.

## Privacy

Camera frames are analysed in the tab and discarded immediately. Only scores, counts, a 10-second timeline and session summaries are saved in `localStorage`. No account, no server, no upload, no video, no audio. Clearing site data removes everything.

FocusTrace is an honest proxy, not a medical tool. It says “likely” rather than pretending to read minds.

## Deploy

### Netlify (one click)

[Deploy FocusTrace to Netlify](https://app.netlify.com/start/deploy?repository=https://github.com/tbbrxz-cell/focustrace)

Connect GitHub, pick the repository, keep the branch as `main`, and approve. `netlify.toml` already sets the publish directory, WASM/MJS MIME types, cache headers and permissions policy.

### Netlify (manual)

1. Push the folder to your own GitHub repository (this copy lives at `tbbrxz-cell/focustrace`, branch `main`).
2. In Netlify choose **Add new site → Import an existing project**, pick the repository and branch.
3. Leave the build command empty and set the publish directory to `.` — `netlify.toml` already does this.
4. Deploy. Camera access works on the HTTPS URL Netlify gives you.

Alternatively, zip the folder and drag it into Netlify Drop. Both work because there is no build step.

## Test checklist

1. Serve the folder and open it — no console errors, onboarding appears once.
2. **Try a demo** — live timer and states change, End produces a summary with score, timeline, state breakdown and 6 tips.
3. Tips tab — 160 tips, search and category filters, 6 For You cards.
4. Insights and History update after a saved session; delete and export work.
5. Settings persist across reload; mirror and overlay toggle.
6. Camera session over HTTPS/localhost — permission prompt, face/hand/pose overlay, pause stops the camera, resume reopens it.
7. Phone width 360 px and tablet 768 px — no horizontal overflow.
8. After a session ends, the browser camera indicator goes off.
