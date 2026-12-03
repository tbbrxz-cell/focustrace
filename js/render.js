/* Rendering for tips, insights, history and the summary sheet. */

import { TIPS, CATEGORIES } from "../tips.js";
import { $, esc, fmtDur, whenLabel, shortDate, dateKey, scoreClass, verdictFor } from "./state.js";
import { recommend, generalTips, tipsFromSession, aggregateIssues, bestWindow } from "./coach.js";

export const catLabel = (id) => CATEGORIES.find((c) => c.id === id)?.label || id;

export function tipCardHTML(tip) {
  return `<article class="tip-card">
    <span class="cat">${esc(catLabel(tip.cat))}</span>
    <h3>${esc(tip.title)}</h3>
    <p>${esc(tip.body)}</p>
    ${tip.why ? `<div class="why"><b>Why now:</b> ${esc(tip.why)}</div>` : ""}
  </article>`;
}

export function tipRowHTML(tip) {
  return `<article class="tip-row">
    <div class="topline"><span class="cat">${esc(catLabel(tip.cat))}</span></div>
    <h3>${esc(tip.title)}</h3>
    <p>${esc(tip.body)}</p>
  </article>`;
}

export function renderTipCards(el, tips) {
  if (!el) return;
  el.innerHTML = tips.map(tipCardHTML).join("");
}

export function renderForYou(sessions) {
  const el = $("#forYouList");
  const note = $("#forYouNote");
  if (!el) return;
  const latest = sessions[0];
  if (latest) {
    renderTipCards(el, tipsFromSession(latest));
    note.textContent = `Based on ${whenLabel(latest.startedAt).toLowerCase()}`;
  } else {
    renderTipCards(el, generalTips(6));
    note.textContent = "finish a session for personal matches";
  }
}

export function renderFilterChips(activeCat) {
  const box = $("#tipFilters");
  if (!box) return;
  box.innerHTML = [{ id: "all", label: `All ${TIPS.length}` }, ...CATEGORIES]
    .map((c) => `<button data-cat="${c.id}" class="${c.id === activeCat ? "active" : ""}">${esc(c.label)}</button>`)
    .join("");
}

export function renderTipLibrary(query, cat) {
  const q = query.trim().toLowerCase();
  const list = TIPS.filter((t) => {
    if (cat !== "all" && t.cat !== cat) return false;
    if (!q) return true;
    return `${t.title} ${t.body} ${catLabel(t.cat)}`.toLowerCase().includes(q);
  });
  const listEl = $("#tipList");
  if (listEl) listEl.innerHTML = list.map(tipRowHTML).join("");
  const countEl = $("#tipCount");
  if (countEl) countEl.textContent = `${list.length} of ${TIPS.length} tips`;
  const empty = $("#tipEmpty");
  if (empty) empty.hidden = list.length > 0;
  return list.length;
}

function statesHTML(states, duration) {
  const rows = [
    ["focused", "Focused", "s-focus"],
    ["distracted", "Distracted", "s-dist"],
    ["drowsy", "Drowsy", "s-drowsy"],
    ["away", "Away", "s-away"],
    ["tabaway", "Tab away", "s-tab"]
  ];
  return rows
    .map(([key, label, cls]) => {
      const pct = duration ? ((states?.[key] || 0) / duration) * 100 : 0;
      return `<div class="state-row"><span>${label}</span><div class="track"><i class="${cls}" style="width:${pct.toFixed(1)}%"></i></div><b>${Math.round(pct)}%</b></div>`;
    })
    .join("");
}

export function timelineHTML(timeline, duration, fallbackStates) {
  if (!duration) return "";
  const parts = [];
  if (Array.isArray(timeline) && timeline.length) {
    let prev = 0;
    for (const entry of timeline) {
      const end = Math.min(duration, Math.max(prev, entry.t || 0));
      if (end > prev) parts.push({ state: entry.state, ms: end - prev });
      prev = end;
    }
    if (prev < duration) {
      parts.push({ state: timeline[timeline.length - 1].state || "focused", ms: duration - prev });
    }
  } else if (fallbackStates) {
    for (const key of ["focused", "distracted", "drowsy", "away", "tabaway"]) {
      if (fallbackStates[key] > 0) parts.push({ state: key, ms: fallbackStates[key] });
    }
  }
  const merged = [];
  for (const p of parts) {
    const last = merged[merged.length - 1];
    if (last && last.state === p.state) last.ms += p.ms;
    else merged.push({ ...p });
  }
  return merged
    .map((p) => {
      const cls = { focused: "focus", distracted: "dist", drowsy: "drowsy", away: "away", tabaway: "tab" }[p.state] || "focus";
      return `<i class="s-${cls}" style="width:${((p.ms / duration) * 100).toFixed(2)}%"></i>`;
    })
    .join("");
}

export function renderInsights(sessions) {
  const empty = $("#insightsEmpty");
  const body = $("#insightsBody");
  if (!sessions.length) {
    empty.hidden = false;
    body.hidden = true;
    return;
  }
  empty.hidden = true;
  body.hidden = false;

  const avg = Math.round(sessions.reduce((a, s) => a + (s.score || 0), 0) / sessions.length);
  const weekAgo = Date.now() - 7 * 864e5;
  const week = sessions.filter((s) => new Date(s.startedAt).getTime() >= weekAgo);
  const focusMs = week.reduce((a, s) => a + (s.states?.focused || 0), 0);
  const best = bestWindow(sessions);

  $("#insAvg").textContent = `${avg}`;
  $("#insAvgNote").textContent = `across ${sessions.length} session${sessions.length === 1 ? "" : "s"}`;
  $("#insFocus").textContent = fmtDur(focusMs);
  $("#insSessions").textContent = `${week.length}`;
  $("#insSessionNote").textContent = week.length === 1 ? "this week" : "this week";
  $("#insBestTime").textContent = best ? { morning: "Morning", afternoon: "Afternoon", evening: "Evening", night: "Late night" }[best.when] : "—";
  $("#insBestNote").textContent = best ? `${Math.round(best.avg)} avg · ${best.count} session${best.count === 1 ? "" : "s"}` : "needs a session";
  $("#insightsRange").textContent = sessions.length > week.length ? "All sessions" : "Last 7 days";

  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    days.push(d);
  }
  const byDay = new Map();
  for (const s of sessions) {
    const k = dateKey(new Date(s.startedAt));
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(s);
  }
  $("#weekChart").innerHTML = days
    .map((d) => {
      const list = byDay.get(dateKey(d)) || [];
      const value = list.length ? Math.round(list.reduce((a, s) => a + (s.score || 0), 0) / list.length) : 0;
      return `<div class="week-col ${list.length ? "" : "zero"}" title="${esc(d.toDateString())} · ${list.length} session${list.length === 1 ? "" : "s"}">
        <b>${list.length ? value : "–"}</b>
        <div class="bar-wrap"><div class="bar" style="height:${Math.max(3, value)}%"></div></div>
        <span>${d.toLocaleDateString([], { weekday: "short" })}</span>
      </div>`;
    })
    .join("");

  const totals = { focused: 0, distracted: 0, drowsy: 0, away: 0, tabaway: 0 };
  for (const s of sessions) for (const k of Object.keys(totals)) totals[k] += s.states?.[k] || 0;
  const total = Object.values(totals).reduce((a, b) => a + b, 0) || 1;
  $("#stateBreak").innerHTML = statesHTML(totals, total);

  const issues = aggregateIssues(sessions);
  $("#issueList").innerHTML = issues.length
    ? issues
        .map(
          (issue, i) => `<div class="issue">
            <span class="rank">${String(i + 1).padStart(2, "0")}</span>
            <span class="txt">${esc(issue.label)}</span>
            <span class="num">${issue.count}×</span>
          </div>`
        )
        .join("")
    : `<p class="hint">No repeated issue yet. Finish another session and patterns will show up here.</p>`;

  $("#recentList").innerHTML = sessions
    .slice(0, 5)
    .map(
      (s) => `<div class="recent-row">
        <div><span class="when">${esc(whenLabel(s.startedAt))}</span><div class="dur">${fmtDur(s.durationMs || 0)} · ${esc(s.issues?.[0]?.label || "No issue noted")}</div></div>
        <span class="dur">${s.mode === "demo" ? "demo" : "camera"}</span>
        <span class="sc ${scoreClass(s.score || 0)}">${s.score || 0}</span>
      </div>`
    )
    .join("");

  const latest = sessions[0];
  const tip = tipsFromSession(latest)[0] || generalTips(1)[0];
  $("#insightTip").innerHTML = tip
    ? `<b>${esc(tip.title)}</b><p>${esc(tip.body)}</p><div class="why">${esc(tip.why || "A good next step.")}</div>`
    : `<p class="hint">Finish a session for a personalised next step.</p>`;
}

export function renderHistory(sessions) {
  const empty = $("#historyEmpty");
  const list = $("#historyList");
  if (!sessions.length) {
    empty.hidden = false;
    list.innerHTML = "";
    return;
  }
  empty.hidden = true;
  list.innerHTML = sessions
    .map(
      (s) => `<article class="hist-card" data-id="${esc(s.id)}">
        <div class="hist-score ${scoreClass(s.score || 0)}">${s.score || 0}</div>
        <div class="hist-main">
          <b>${esc(whenLabel(s.startedAt))}</b>
          <span>${fmtDur(s.durationMs || 0)} · ${esc(s.issues?.[0]?.label || "No issue noted")}</span>
          <div class="tags">
            <span class="tag">${s.mode === "demo" ? "Demo" : "Camera"}</span>
            <span class="tag">${Math.round((s.states?.focused || 0) / Math.max(1, s.durationMs || 1) * 100)}% focused</span>
            ${s.goalMin ? `<span class="tag">${s.goalMin}m goal</span>` : ""}
          </div>
        </div>
        <div class="hist-actions">
          <button class="mini-btn del" data-del="${esc(s.id)}" aria-label="Delete session" title="Delete">✕</button>
        </div>
      </article>`
    )
    .join("");
}

export function renderSummary(s) {
  const score = s.score || 0;
  $("#sumScore").textContent = score;
  $("#sumScore").style.color = score >= 80 ? "#d4ff3f" : score >= 60 ? "#ffc266" : "#ff7d7d";
  const arc = $("#sumArc");
  arc.setAttribute("stroke", score >= 80 ? "#d4ff3f" : score >= 60 ? "#ffc266" : "#ff7d7d");
  arc.style.strokeDashoffset = String(377 * (1 - clamp01(score / 100)));
  $("#sumDuration").textContent = fmtDur(s.durationMs || 0);
  $("#sumFocused").textContent = `${Math.round((s.states?.focused || 0) / Math.max(1, s.durationMs || 1) * 100)}%`;
  $("#sumStreak").textContent = fmtDur(s.longestStreak || 0);
  $("#sumBreaks").textContent = String(s.metrics?.breaks || 0);
  $("#sumVerdict").textContent = verdictFor(score);
  $("#sumTimeline").innerHTML = timelineHTML(s.timeline, s.durationMs || 1, s.states);
  $("#sumTimelineNote").textContent = `${Math.max(1, Math.round((s.durationMs || 0) / 60000))} min · 10-second blocks`;
  $("#sumStates").innerHTML = statesHTML(s.states, s.durationMs || 1);

  const issues = s.issues || [];
  $("#sumIssueWrap").hidden = issues.length === 0;
  $("#sumIssues").innerHTML = issues
    .map(
      (issue, i) => `<div class="issue ${issue.tone === "good" ? "good" : ""}">
        <span class="rank">${String(i + 1).padStart(2, "0")}</span>
        <span class="txt">${esc(issue.label)}</span>
        <span class="num">${esc(issue.value)}</span>
      </div>`
    )
    .join("");

  renderTipCards($("#sumTips"), tipsFromSession(s));
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}
