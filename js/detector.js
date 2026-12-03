/* MediaPipe detector: camera, face, hands, posture, light, overlay.
 *
 * Accuracy notes
 * - Head pose comes from MediaPipe's facial transformation matrix, not a
 *   nose/eye ratio. A short neutral calibration removes camera offset.
 * - Gaze combines iris position with the eye-look blendshapes. Both are
 *   smoothed with a time-based filter, then debounced so a single noisy
 *   frame cannot change the session state.
 * - The largest, most central face is tracked. A second face only counts
 *   when it is close enough to be a real person at the desk, not a poster.
 * - Hands only count as "to face" when a fingertip is genuinely near the
 *   face, and it must persist before it changes the state.
 */

import { clamp, THRESHOLDS } from "./state.js";

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17]
];

const POSE_CONNECTIONS = [
  [11, 12], [11, 23], [12, 24], [23, 24],
  [7, 11], [8, 12], [7, 8], [11, 13], [12, 14]
];

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function wrapDeg(value) {
  let v = value % 360;
  if (v > 180) v -= 360;
  if (v < -180) v += 360;
  return v;
}

/* Time-aware exponential smoothing. tau is the time to cover ~63% of a step. */
function smooth(prev, next, tau, dt) {
  const alpha = 1 - Math.exp(-Math.max(0, dt) / Math.max(1, tau));
  return prev + (next - prev) * alpha;
}

export function createDetector({ video, canvas, getSettings, onStatus }) {
  let vision = null;
  let fileset = null;
  let face = null;
  let hand = null;
  let pose = null;
  let handTried = false;
  let poseTried = false;
  let stream = null;
  let tick = 0;

  let lastFaceLm = null;
  let lastHandsLm = [];
  let lastPoseLm = null;
  let prevHandCenters = [];
  let lastGazeEvent = 0;
  let lastHandEvent = 0;
  let lastBrightness = 0;
  let faceMissingSince = 0;

  const modelTs = { face: 0, hand: 0, pose: 0 };
  const holdTimers = {};

  /* A neutral head pose is measured once per session. It removes the camera
     being off to one side, and it keeps a laptop screen below eye level from
     reading as "looking down" forever. */
  const neutral = {
    done: false,
    yaw: 0,
    pitch: 0,
    samplesYaw: [],
    samplesPitch: [],
    flip: 0
  };

  const metrics = {
    gazeAway: 0,
    handFace: 0,
    blinkCount: 0,
    yawnCount: 0,
    slouchMs: 0,
    fidgetMs: 0,
    multiFaceMs: 0,
    lowLightMs: 0,
    closedMs: 0
  };

  const flags = {
    faceVisible: false,
    faceCount: 0,
    lastFaceSeen: 0,
    gazeOff: false,
    headOff: false,
    drowsyNow: false,
    drowsyUntil: 0,
    handNear: false,
    handsVisible: 0,
    fidgetNow: false,
    slouching: false,
    slouchScore: 0,
    lowLight: false,
    lightLevel: 128,
    multiFace: false,
    closedSince: 0,
    yawnStart: 0,
    lastYawnAt: 0,
    wasDrift: false,
    wasHandNear: false,
    lastState: "focused",
    faceBox: null,
    gazeHS: 0,
    gazeVS: 0,
    yawS: 0,
    pitchS: 0,
    yawRel: 0,
    pitchRel: 0,
    irisH: 0,
    irisV: 0,
    blendH: 0,
    blendV: 0,
    eyeOpen: 0,
    faceArea: 0,
    calibrated: false,
    matrixOk: false,
    yawn: false,
    drifting: false
  };

  const debug = {
    yawAbs: 0,
    pitchAbs: 0,
    yawRel: 0,
    pitchRel: 0,
    irisH: 0,
    irisV: 0,
    blendH: 0,
    blendV: 0,
    ear: 0,
    blinkL: 0,
    blinkR: 0,
    jawOpen: 0,
    faceArea: 0,
    handNear: false,
    slouchRaw: 0,
    neck: 0,
    slope: 0,
    headOffset: 0,
    lean: 0,
    faceCount: 0,
    matrixOk: false,
    neutralYaw: 0,
    neutralPitch: 0
  };

  const brightCanvas = document.createElement("canvas");
  brightCanvas.width = 64;
  brightCanvas.height = 48;
  const brightCtx = brightCanvas.getContext("2d", { willReadFrequently: true });

  async function make(cls, opts) {
    const { modelPath, ...rest } = opts;
    const base = { ...rest, runningMode: "VIDEO" };
    try {
      return await cls.createFromOptions(fileset, {
        ...base,
        baseOptions: { modelAssetPath: modelPath, delegate: "GPU" }
      });
    } catch (err) {
      console.warn("[FocusTrace] GPU delegate unavailable, falling back to CPU", err);
      return await cls.createFromOptions(fileset, {
        ...base,
        baseOptions: { modelAssetPath: modelPath, delegate: "CPU" }
      });
    }
  }

  async function loadFace() {
    if (face) return;
    onStatus?.("Loading vision engine…");
    if (!vision) {
      vision = await import("../vendor/vision_bundle.mjs");
      const wasm = new URL("../vendor/wasm", import.meta.url).href.replace(/\/$/, "");
      fileset = await vision.FilesetResolver.forVisionTasks(wasm);
    }
    onStatus?.("Loading face model…");
    face = await make(vision.FaceLandmarker, {
      modelPath: new URL("../models/face_landmarker.task", import.meta.url).href,
      numFaces: 2,
      minFaceDetectionConfidence: 0.55,
      minFacePresenceConfidence: 0.55,
      minTrackingConfidence: 0.6,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true
    });
    onStatus?.("Face model ready");
  }

  async function loadAux() {
    if (!hand && !handTried && vision) {
      handTried = true;
      try {
        onStatus?.("Loading hand model…");
        hand = await make(vision.HandLandmarker, {
          modelPath: new URL("../models/hand_landmarker.task", import.meta.url).href,
          numHands: 2,
          minHandDetectionConfidence: 0.55,
          minHandPresenceConfidence: 0.55,
          minTrackingConfidence: 0.6
        });
      } catch (err) {
        console.warn("[FocusTrace] hand model failed", err);
      }
    }
    if (!pose && !poseTried && vision) {
      poseTried = true;
      try {
        onStatus?.("Loading posture model…");
        pose = await make(vision.PoseLandmarker, {
          modelPath: new URL("../models/pose_landmarker_full.task", import.meta.url).href,
          numPoses: 1,
          minPoseDetectionConfidence: 0.55,
          minPosePresenceConfidence: 0.55,
          minTrackingConfidence: 0.6
        });
      } catch (err) {
        console.warn("[FocusTrace] full posture model failed, trying lite", err);
        try {
          pose = await make(vision.PoseLandmarker, {
            modelPath: new URL("../models/pose_landmarker_lite.task", import.meta.url).href,
            numPoses: 1
          });
        } catch (err2) {
          console.warn("[FocusTrace] posture model failed", err2);
        }
      }
    }
    onStatus?.(statusText());
  }

  function statusText() {
    const parts = ["face"];
    if (hand) parts.push("hands");
    if (pose) parts.push("posture");
    return `Tracking · ${parts.join(" + ")}`;
  }

  async function openCamera(deviceId) {
    closeCamera();
    const videoConstraints = {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      facingMode: "user"
    };
    if (deviceId) videoConstraints.deviceId = { ideal: deviceId };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: videoConstraints });
    } catch (err) {
      if (deviceId) {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { width: { ideal: 1280 }, height: { ideal: 720 } }
        });
      } else {
        throw err;
      }
    }
    video.srcObject = stream;
    try {
      await video.play();
    } catch {}
    await new Promise((resolve) => {
      if (video.videoWidth) return resolve();
      const done = () => {
        video.removeEventListener("loadedmetadata", done);
        resolve();
      };
      video.addEventListener("loadedmetadata", done);
      setTimeout(resolve, 1500);
    });
    if (canvas && video.videoWidth) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
    }
    return stream;
  }

  function closeCamera() {
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
      stream = null;
    }
    try {
      video.srcObject = null;
    } catch {}
  }

  function reset() {
    for (const key of Object.keys(metrics)) metrics[key] = 0;
    flags.faceVisible = false;
    flags.faceCount = 0;
    flags.lastFaceSeen = 0;
    flags.gazeOff = false;
    flags.headOff = false;
    flags.drowsyNow = false;
    flags.drowsyUntil = 0;
    flags.handNear = false;
    flags.handsVisible = 0;
    flags.fidgetNow = false;
    flags.slouching = false;
    flags.slouchScore = 0;
    flags.lowLight = false;
    flags.lightLevel = 128;
    flags.multiFace = false;
    flags.closedSince = 0;
    flags.yawnStart = 0;
    flags.lastYawnAt = 0;
    flags.wasDrift = false;
    flags.wasHandNear = false;
    flags.lastState = "focused";
    flags.faceBox = null;
    flags.gazeHS = 0;
    flags.gazeVS = 0;
    flags.yawS = 0;
    flags.pitchS = 0;
    flags.yawRel = 0;
    flags.pitchRel = 0;
    flags.irisH = 0;
    flags.irisV = 0;
    flags.blendH = 0;
    flags.blendV = 0;
    flags.eyeOpen = 0;
    flags.faceArea = 0;
    flags.calibrated = false;
    flags.matrixOk = false;
    flags.yawn = false;
    flags.drifting = false;
    lastFaceLm = null;
    lastHandsLm = [];
    lastPoseLm = null;
    prevHandCenters = [];
    lastGazeEvent = 0;
    lastHandEvent = 0;
    lastBrightness = 0;
    faceMissingSince = 0;
    tick = 0;
    for (const key of Object.keys(holdTimers)) delete holdTimers[key];
    neutral.done = false;
    neutral.yaw = 0;
    neutral.pitch = 0;
    neutral.samplesYaw = [];
    neutral.samplesPitch = [];
    neutral.flip = 0;
  }

  function boxOf(lm) {
    let minX = 1;
    let minY = 1;
    let maxX = 0;
    let maxY = 0;
    for (let i = 0; i < lm.length; i++) {
      const p = lm[i];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const w = Math.max(0, maxX - minX);
    const h = Math.max(0, maxY - minY);
    return { minX, minY, maxX, maxY, w, h, area: w * h, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
  }

  function pickFace(landmarks) {
    if (!landmarks.length) return null;
    let best = -1;
    let bestBox = null;
    let bestLm = null;
    for (const lm of landmarks) {
      const box = boxOf(lm);
      const offCenter = Math.hypot(box.cx - 0.5, box.cy - 0.45);
      const weight = box.area * (1 - clamp(offCenter, 0, 0.7) * 0.35);
      if (weight > best) {
        best = weight;
        bestBox = box;
        bestLm = lm;
      }
    }
    return { lm: bestLm, box: bestBox };
  }

  function faceBoxes(landmarks) {
    return landmarks.map((lm) => boxOf(lm));
  }

  /* Head angles from the facial transformation matrix. The matrix is
     column-major; the third column is the face's forward axis. */
  function anglesFromMatrix(data) {
    if (!data || data.length < 11) return null;
    let x = data[8];
    let y = data[9];
    let z = data[10];
    const len = Math.hypot(x, y, z);
    if (len < 1e-6) return null;
    x /= len;
    y /= len;
    z /= len;
    if (!neutral.flip) {
      /* Confirm once whether the canonical face looks toward +Z or -Z. */
      if (Math.abs(z) > 0.55) neutral.flip = z < 0 ? -1 : 1;
    }
    const flip = neutral.flip || 1;
    x *= flip;
    y *= flip;
    z *= flip;
    const yaw = (Math.atan2(x, z) * 180) / Math.PI;
    const pitch = (Math.atan2(y, Math.hypot(x, z)) * 180) / Math.PI;
    return { yaw, pitch };
  }

  function fallbackYaw(lm) {
    const eyeL = lm[33];
    const eyeR = lm[263];
    const nose = lm[1];
    const eyeMidX = (eyeL.x + eyeR.x) / 2;
    const faceW = Math.max(1e-4, dist(eyeL, eyeR));
    const ratio = (nose.x - eyeMidX) / faceW;
    return (Math.asin(clamp(ratio * 2, -1, 1)) * 180) / Math.PI;
  }

  function calibrateNeutral(yaw, pitch, area) {
    if (neutral.done) return;
    if (area < 0.018) return;
    if (Math.abs(yaw) > 55 || Math.abs(pitch) > 42) return;
    neutral.samplesYaw.push(yaw);
    neutral.samplesPitch.push(pitch);
    if (neutral.samplesYaw.length >= 22) {
      neutral.yaw = median(neutral.samplesYaw);
      neutral.pitch = median(neutral.samplesPitch);
      neutral.done = true;
      flags.calibrated = true;
      debug.neutralYaw = neutral.yaw;
      debug.neutralPitch = neutral.pitch;
      onStatus?.(statusText());
    }
  }

  /* Debounce a raw boolean. A state only flips after it has held for its
     delay, so blink noise or one bad frame never changes the session. */
  function hold(key, current, raw, dt, onMs, offMs) {
    const timerKey = `t:${key}`;
    if (raw === current) {
      holdTimers[timerKey] = 0;
      return current;
    }
    holdTimers[timerKey] = (holdTimers[timerKey] || 0) + dt;
    const delay = raw ? onMs : offMs;
    if (holdTimers[timerKey] >= delay) {
      holdTimers[timerKey] = 0;
      return raw;
    }
    return current;
  }

  function analyse(now, dt) {
    const settings = getSettings();
    const T = THRESHOLDS[settings.sensitivity] || THRESHOLDS.balanced;
    tick++;

    if (!face) return flags.lastState;

    const ts = Math.max(now, modelTs.face + 1);
    modelTs.face = ts;

    let faceRes;
    try {
      faceRes = face.detectForVideo(video, ts);
    } catch (err) {
      console.warn("[FocusTrace] face frame skipped", err);
      return flags.lastState;
    }

    const allFaces = faceRes.faceLandmarks || [];
    flags.faceCount = allFaces.length;
    debug.faceCount = allFaces.length;

    const chosen = pickFace(allFaces);
    const boxes = faceBoxes(allFaces);

    if (!chosen) {
      if (!faceMissingSince) faceMissingSince = now;
      const missingMs = now - faceMissingSince;
      if (missingMs > 420) {
        flags.faceVisible = false;
        flags.gazeOff = true;
        flags.headOff = false;
        flags.yawRel = 0;
        flags.pitchRel = 0;
        lastFaceLm = null;
        flags.faceBox = null;
        flags.faceArea = 0;
      }
      drawOverlay();
      return decide(now);
    }

    /* A second face only matters when it is a plausible person at the desk. */
    const bestBox = chosen.box;
    let second = null;
    for (const box of boxes) {
      if (box === bestBox) continue;
      if (box.area > bestBox.area * 0.34 && box.area > 0.012) {
        second = box;
        break;
      }
    }
    if (second) metrics.multiFaceMs += dt;
    flags.multiFace = hold("multi", flags.multiFace, !!second, dt, 500, 400);
    debug.multiFace = !!second;

    const lm = chosen.lm;
    flags.faceArea = bestBox.area;
    debug.faceArea = bestBox.area;
    flags.faceBox = bestBox;
    lastFaceLm = lm;
    faceMissingSince = 0;
    flags.faceVisible = true;
    flags.lastFaceSeen = now;

    /* ── head pose ─────────────────────────────────── */
    const matrix = faceRes.facialTransformationMatrixes?.[0]?.data;
    const matrixAngles = anglesFromMatrix(matrix);
    let yawAbs;
    let pitchAbs = 0;
    let matrixOk = false;
    if (matrixAngles) {
      yawAbs = matrixAngles.yaw;
      pitchAbs = matrixAngles.pitch;
      matrixOk = true;
    } else {
      yawAbs = fallbackYaw(lm);
      matrixOk = false;
    }
    flags.matrixOk = matrixOk;
    debug.matrixOk = matrixOk;
    debug.yawAbs = yawAbs;
    debug.pitchAbs = pitchAbs;

    calibrateNeutral(yawAbs, pitchAbs, bestBox.area);

    const baseYaw = neutral.done ? neutral.yaw : 0;
    const basePitch = neutral.done ? neutral.pitch : 0;
    const yawRel = wrapDeg(yawAbs - baseYaw);
    const pitchRel = pitchAbs - basePitch;
    debug.yawRel = yawRel;
    debug.pitchRel = pitchRel;

    flags.yawRel = smooth(flags.yawRel, yawRel, 110, dt);
    flags.pitchRel = smooth(flags.pitchRel, pitchRel, 130, dt);

    const yawLimit = T.yaw;
    const pitchUp = 17;
    const pitchDown = T.pitchDown;
    const headRaw =
      Math.abs(flags.yawRel) > yawLimit ||
      flags.pitchRel < -pitchUp ||
      flags.pitchRel > pitchDown;
    flags.headOff = hold("head", flags.headOff, headRaw, dt, 320, 260);

    /* ── gaze: iris position + blendshapes ─────────── */
    const eyeL = lm[33];
    const eyeR = lm[263];
    const innerL = lm[133];
    const innerR = lm[362];
    const irisL = lm[468] && lm[472]
      ? {
          x: (lm[468].x + lm[469].x + lm[470].x + lm[471].x + lm[472].x) / 5,
          y: (lm[468].y + lm[469].y + lm[470].y + lm[471].y + lm[472].y) / 5
        }
      : null;
    const irisR = lm[473] && lm[477]
      ? {
          x: (lm[473].x + lm[474].x + lm[475].x + lm[476].x + lm[477].x) / 5,
          y: (lm[473].y + lm[474].y + lm[475].y + lm[476].y + lm[477].y) / 5
        }
      : null;

    let irisH = 0;
    let irisV = 0;
    let haveIris = false;
    if (irisL && irisR) {
      const lw = innerL.x - eyeL.x;
      const rw = eyeR.x - innerR.x;
      if (Math.abs(lw) > 1e-4 && Math.abs(rw) > 1e-4) {
        const rl = (irisL.x - eyeL.x) / lw;
        const rr = (irisR.x - innerR.x) / rw;
        irisH = (rl + rr) / 2 - 0.5;
        const lv = (irisL.y - lm[159].y) / Math.max(1e-4, lm[145].y - lm[159].y);
        const rv = (irisR.y - lm[386].y) / Math.max(1e-4, lm[374].y - lm[386].y);
        irisV = (lv + rv) / 2 - 0.5;
        haveIris = true;
      }
    }

    const categories = faceRes.faceBlendshapes?.[0]?.categories || [];
    const bs = new Map(categories.map((c) => [c.categoryName, c.score || 0]));
    const g = (name) => bs.get(name) || 0;

    const blendH = (g("eyeLookOutLeft") + g("eyeLookInRight") - g("eyeLookInLeft") - g("eyeLookOutRight")) / 2;
    const blendV = (g("eyeLookDownLeft") + g("eyeLookDownRight") - g("eyeLookUpLeft") - g("eyeLookUpRight")) / 2;

    debug.irisH = irisH;
    debug.irisV = irisV;
    debug.blendH = blendH;
    debug.blendV = blendV;
    debug.haveIris = haveIris;

    /* Iris and blendshape signs are aligned, then averaged. The iris is more
       precise close up; the blendshape survives a slightly turned head. */
    const irisScale = 2.4;
    const gazeHRaw = haveIris && Math.abs(irisH) < 0.34
      ? irisH * irisScale * 0.72 + blendH * 0.28
      : blendH;
    const gazeVRaw = haveIris && Math.abs(irisV) < 0.34
      ? irisV * irisScale * 0.6 + blendV * 0.4
      : blendV;

    flags.irisH = irisH;
    flags.irisV = irisV;
    flags.blendH = blendH;
    flags.blendV = blendV;
    flags.gazeHS = smooth(flags.gazeHS, gazeHRaw, 90, dt);
    flags.gazeVS = smooth(flags.gazeVS, gazeVRaw, 110, dt);
    debug.gazeHS = flags.gazeHS;
    debug.gazeVS = flags.gazeVS;

    const gazeRaw = Math.abs(flags.gazeHS) > T.gazeH || flags.gazeVS > T.gazeV;
    flags.gazeOff = hold("gaze", flags.gazeOff, gazeRaw, dt, 300, 220);

    const drift = flags.gazeOff || flags.headOff;
    flags.drifting = drift;
    if (drift) {
      if (!flags.wasDrift && now - lastGazeEvent > 1600) {
        metrics.gazeAway++;
        lastGazeEvent = now;
      }
      flags.wasDrift = true;
    } else {
      flags.wasDrift = false;
    }

    /* ── blink, yawn and drowsiness ────────────────── */
    const earL = Math.abs(lm[159].y - lm[145].y) / Math.max(1e-4, Math.abs(lm[133].x - lm[33].x));
    const earR = Math.abs(lm[386].y - lm[374].y) / Math.max(1e-4, Math.abs(lm[263].x - lm[362].x));
    const ear = (earL + earR) / 2;
    const blinkL = g("eyeBlinkLeft");
    const blinkR = g("eyeBlinkRight");
    debug.ear = ear;
    debug.blinkL = blinkL;
    debug.blinkR = blinkR;
    flags.eyeOpen = ear > 0.15 ? 1 : 0;

    let closed = false;
    if (bs.size) closed = (blinkL + blinkR) / 2 > T.blink || ear < 0.13;
    else closed = ear < 0.13;

    if (closed) {
      if (!flags.closedSince) flags.closedSince = now;
      metrics.closedMs += dt;
    } else if (flags.closedSince) {
      const held = now - flags.closedSince;
      if (held > 45 && held < 760) metrics.blinkCount++;
      flags.closedSince = 0;
    }
    const closedLong = !!flags.closedSince && now - flags.closedSince > 1200;

    const jawOpen = g("jawOpen");
    debug.jawOpen = jawOpen;
    flags.yawn = jawOpen > 0.52 && now - flags.lastYawnAt > 5500;
    if (flags.yawn) {
      if (!flags.yawnStart) flags.yawnStart = now;
      if (now - flags.yawnStart > 620) {
        metrics.yawnCount++;
        flags.lastYawnAt = now;
        flags.drowsyUntil = now + 4500;
        flags.yawnStart = 0;
      }
    } else {
      flags.yawnStart = 0;
    }
    flags.drowsyNow = closedLong || now < flags.drowsyUntil;

    /* ── hands ─────────────────────────────────────── */
    if (hand && tick % 2 === 0) {
      const hts = Math.max(now + 0.5, modelTs.hand + 1);
      modelTs.hand = hts;
      let handRes;
      try {
        handRes = hand.detectForVideo(video, hts);
      } catch {
        handRes = null;
      }
      const hands = handRes?.landmarks || [];
      flags.handsVisible = hands.length;
      lastHandsLm = hands;

      /* Tight face radius from the chin, forehead and cheekbones. A hand at
         the keyboard or resting on the chest should not count. */
      const faceCenter = { x: (lm[1].x + lm[152].x) / 2, y: (lm[1].y + lm[152].y) / 2 };
      const faceRadius = Math.max(
        1e-4,
        Math.max(dist(faceCenter, lm[10]), dist(faceCenter, lm[152]), dist(faceCenter, lm[234]), dist(faceCenter, lm[454]))
      );
      let nearRaw = false;
      for (const h of hands) {
        for (const idx of [4, 8, 12, 16, 20]) {
          const p = h[idx];
          if (!p) continue;
          const d = dist(p, faceCenter);
          if (d < faceRadius * 0.78) nearRaw = true;
          if (
            p.x > bestBox.minX - 0.015 &&
            p.x < bestBox.maxX + 0.015 &&
            p.y > bestBox.minY - 0.015 &&
            p.y < bestBox.maxY + 0.02
          ) {
            nearRaw = true;
          }
        }
      }

      flags.handNear = hold("hand", flags.handNear, nearRaw, dt, 520, 380);
      if (flags.handNear && !flags.wasHandNear && now - lastHandEvent > 5500) {
        metrics.handFace++;
        lastHandEvent = now;
      }
      flags.wasHandNear = flags.handNear;

      const centers = hands.map((h) => ({ x: (h[0].x + h[9].x) / 2, y: (h[0].y + h[9].y) / 2 }));
      let moved = 0;
      if (centers.length && prevHandCenters.length) {
        const count = Math.min(centers.length, prevHandCenters.length);
        for (let i = 0; i < count; i++) moved += dist(centers[i], prevHandCenters[i]);
      }
      const seconds = Math.max(0.05, dt / 1000);
      const scale = Math.max(0.06, bestBox.w);
      const speed = moved / seconds / scale;
      flags.fidgetNow = speed > 1.9;
      if (flags.fidgetNow) metrics.fidgetMs += dt * 2;
      prevHandCenters = centers;
    } else if (tick % 2 !== 0) {
      flags.fidgetNow = false;
    }

    /* ── posture ───────────────────────────────────── */
    if (pose && tick % 3 === 0) {
      const pts = Math.max(now + 0.7, modelTs.pose + 1);
      modelTs.pose = pts;
      let poseRes;
      try {
        poseRes = pose.detectForVideo(video, pts);
      } catch {
        poseRes = null;
      }
      const pl = poseRes?.landmarks?.[0];
      lastPoseLm = pl || null;

      if (pl && (pl[11]?.visibility ?? 0) > 0.55 && (pl[12]?.visibility ?? 0) > 0.55) {
        const shW = Math.max(1e-4, dist(pl[11], pl[12]));
        const slope = Math.abs(pl[11].y - pl[12].y) / shW;
        const earMid = { x: (pl[7].x + pl[8].x) / 2, y: (pl[7].y + pl[8].y) / 2 };
        const shMid = { x: (pl[11].x + pl[12].x) / 2, y: (pl[11].y + pl[12].y) / 2 };
        const neck = dist(earMid, shMid) / shW;
        const headOffset = Math.abs(earMid.x - shMid.x) / shW;
        let lean = 0;
        if ((pl[23]?.visibility ?? 0) > 0.5 && (pl[24]?.visibility ?? 0) > 0.5) {
          const hipMid = { x: (pl[23].x + pl[24].x) / 2, y: (pl[23].y + pl[24].y) / 2 };
          const torso = Math.max(1e-4, dist(shMid, hipMid));
          lean = Math.abs(shMid.x - hipMid.x) / torso;
        }

        const neckScore = clamp((0.54 - neck) / 0.18, 0, 1);
        const slopeScore = clamp((slope - 0.055) / 0.1, 0, 1);
        const headScore = clamp((headOffset - 0.16) / 0.13, 0, 1);
        const leanScore = clamp((lean - 0.1) / 0.12, 0, 1);
        const raw = Math.max(neckScore, slopeScore * 0.85, headScore, leanScore * 0.8);
        debug.neck = neck;
        debug.slope = slope;
        debug.headOffset = headOffset;
        debug.lean = lean;
        debug.slouchRaw = raw;
        flags.slouchScore = smooth(flags.slouchScore, raw, 900, dt);
      } else {
        flags.slouchScore = smooth(flags.slouchScore, 0, 1200, dt);
      }
      flags.slouching = flags.slouchScore > T.slouch;
    }
    if (flags.slouching) metrics.slouchMs += dt;

    /* ── room light ────────────────────────────────── */
    if (now - lastBrightness > 1000 && video.videoWidth) {
      lastBrightness = now;
      try {
        brightCtx.drawImage(video, 0, 0, 64, 48);
        const data = brightCtx.getImageData(0, 0, 64, 48).data;
        let sum = 0;
        for (let i = 0; i < data.length; i += 4) {
          sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        }
        flags.lightLevel = sum / (64 * 48);
        flags.lowLight = flags.lightLevel < 42;
      } catch {}
      if (flags.lowLight) metrics.lowLightMs += 1000;
    }

    drawOverlay();
    return decide(now);
  }

  function decide(now) {
    let state = "focused";
    if (!flags.faceVisible && now - flags.lastFaceSeen > 2500) state = "away";
    else if (flags.drowsyNow) state = "drowsy";
    else if (flags.gazeOff || flags.headOff || flags.handNear || flags.multiFace) state = "distracted";
    flags.lastState = state;
    return state;
  }

  function drawOverlay() {
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);
    if (!getSettings().overlay) return;

    const unit = Math.max(1.4, w / 460);

    if (lastFaceLm) {
      const lm = lastFaceLm;
      ctx.strokeStyle = "rgba(212, 255, 63, 0.78)";
      ctx.fillStyle = "rgba(212, 255, 63, 0.95)";
      ctx.lineWidth = unit;
      if (flags.faceBox) {
        const b = flags.faceBox;
        const pad = b.w * 0.03;
        ctx.strokeRect((b.minX - pad) * w, (b.minY - pad) * h, (b.w + pad * 2) * w, (b.h + pad * 2) * h);
      }
      for (const idx of [33, 263, 1, 468, 473]) {
        const p = lm[idx];
        if (!p) continue;
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, unit * 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.beginPath();
      if (lm[13] && lm[14]) {
        ctx.moveTo(lm[13].x * w, lm[13].y * h);
        ctx.lineTo(lm[14].x * w, lm[14].y * h);
        ctx.stroke();
      }
    }

    if (lastHandsLm && lastHandsLm.length) {
      ctx.strokeStyle = "rgba(95, 168, 255, 0.78)";
      ctx.fillStyle = "rgba(95, 168, 255, 0.9)";
      ctx.lineWidth = unit * 0.9;
      for (const hand of lastHandsLm) {
        for (const [a, b] of HAND_CONNECTIONS) {
          const p = hand[a];
          const q = hand[b];
          if (!p || !q) continue;
          ctx.beginPath();
          ctx.moveTo(p.x * w, p.y * h);
          ctx.lineTo(q.x * w, q.y * h);
          ctx.stroke();
        }
        for (const p of hand) {
          ctx.beginPath();
          ctx.arc(p.x * w, p.y * h, unit * 0.85, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    if (lastPoseLm) {
      ctx.strokeStyle = "rgba(255, 194, 102, 0.75)";
      ctx.lineWidth = unit * 1.2;
      for (const [a, b] of POSE_CONNECTIONS) {
        const p = lastPoseLm[a];
        const q = lastPoseLm[b];
        if (!p || !q) continue;
        ctx.beginPath();
        ctx.moveTo(p.x * w, p.y * h);
        ctx.lineTo(q.x * w, q.y * h);
        ctx.stroke();
      }
      ctx.fillStyle = "rgba(255, 194, 102, 0.9)";
      for (const idx of [7, 8, 11, 12, 23, 24]) {
        const p = lastPoseLm[idx];
        if (!p) continue;
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, unit * 1.3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  return {
    loadFace,
    loadAux,
    openCamera,
    closeCamera,
    analyse,
    reset,
    drawOverlay,
    metrics,
    flags,
    debug,
    get faceReady() {
      return !!face;
    },
    get cameraActive() {
      return !!stream;
    },
    get statusText() {
      return statusText();
    }
  };
}
