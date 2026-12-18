const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

const root = document.getElementById("app");
const DONE = new Set(["FT", "AET", "PEN"]);
const LIVE = new Set(["1H", "2H", "HT", "ET", "BT", "P", "LIVE", "INT", "SUSP"]);
const UPCOMING = new Set(["NS", "TBD"]);

const state = {
  me: null, view: "home", source: null, lastLeague: null, date: dateOffset(0), fixtures: null, loading: false, error: "",
  search: "", results: null, searching: false, picks: new Map(), data: new Map(),
  id: null, matchError: "", agentBusy: false, agentMsg: "", predictMsg: "", homeScroll: 0
};

/* ---------- helpers ---------- */
function dateOffset(days) {
  const d = new Date(Date.now() + days * 864e5);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const timeOf = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const dayTime = (iso) => new Date(iso).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

async function api(path) {
  const res = await fetch(path, { headers: { Accept: "application/json", Authorization: `tma ${tg?.initData || ""}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status}).`), { status: res.status, userId: data.userId });
  return data;
}

/* ---------- views ---------- */
function gate(title, detail = "") {
  return `<div class="empty"><h1>${esc(title)}</h1><p>${esc(detail)}</p></div>`;
}

function fixtureRow(f, withDate) {
  const g = f.goals || {};
  const when = DONE.has(f.status) ? `FT ${num(g.home)}-${num(g.away)}` :
    LIVE.has(f.status) ? `${f.elapsed || ""}' ${num(g.home)}-${num(g.away)}` : withDate ? dayTime(f.date) : timeOf(f.date);
  const pick = state.picks.get(f.id);
  return `<button class="fx" data-act="open" data-id="${f.id}"><span class="t ${LIVE.has(f.status) ? "live" : ""}">${esc(when)}</span><span class="teams"><b>${esc(f.home.name)}</b><b>${esc(f.away.name)}</b></span>${pick ? `<span class="pickbadge">${esc(pick)}</span>` : `<span class="chev">›</span>`}</button>`;
}

function homeView() {
  const s = state.source;
  const chips = state.me.leagues.map((l) => `<button class="chip ${s.type === "league" && s.id === l.id ? "on" : ""}" data-act="league" data-id="${l.id}" data-name="${esc(l.name)}">${esc(l.name)}</button>`).join("");
  const days = [["Yesterday", -1], ["Today", 0], ["Tomorrow", 1]].map(([label, off]) => `<button class="chip ${state.date === dateOffset(off) ? "on" : ""}" data-act="date" data-date="${dateOffset(off)}">${label}</button>`).join("");
  const upcoming = (state.fixtures || []).filter((f) => UPCOMING.has(f.status)).length;
  let list = "";
  if (state.loading) list = `<p class="empty">Loading fixtures…</p>`;
  else if (state.error) list = `<p class="error">${esc(state.error)}</p>`;
  else if (state.fixtures && !state.fixtures.length) list = `<p class="empty">No matches found here.</p>`;
  else if (state.fixtures) list = `<div class="list">${state.fixtures.map((f) => fixtureRow(f, s.type === "team")).join("")}</div>${upcoming ? `<button class="btn ghost wide" data-act="predict" ${state.predictMsg.startsWith("Analyzing") ? "disabled" : ""}>${esc(state.predictMsg.startsWith("Analyzing") ? state.predictMsg : "Predict upcoming matches (statistics)")}</button>` : ""}${state.predictMsg && !state.predictMsg.startsWith("Analyzing") ? `<p class="note">${esc(state.predictMsg)}</p>` : ""}`;
  let results = "";
  if (state.searching) results = `<p class="note">Searching…</p>`;
  else if (state.results) {
    const rows = [
      ...state.results.teams.map((t) => `<button class="row" data-act="team" data-id="${t.id}" data-name="${esc(t.name)}"><span>${esc(t.name)} <small>${esc(t.country)}</small></span><small>Next matches ›</small></button>`),
      ...state.results.leagues.map((l) => `<button class="row" data-act="league" data-id="${l.id}" data-name="${esc(l.name)}"><span>${esc(l.name)} <small>${esc(l.country)}</small></span><small>Competition ›</small></button>`)
    ];
    results = rows.length ? `<div class="list results">${rows.join("")}</div>` : `<p class="note">Nothing found.</p>`;
  }
  const title = s.type === "live" ? "Live now" : s.type === "team" ? `Next matches · ${s.name}` : s.name;
  return `<h1>Football forecasts</h1><p class="sub">Season form, standings, odds and a web-checked pick for every match.</p>
    <form class="search" id="search-form"><input id="q" type="search" placeholder="Find a team or competition" value="${esc(state.search)}" autocomplete="off"><button class="btn" type="submit">Search</button></form>
    ${results}
    <div class="chips">${chips}<button class="chip ${s.type === "live" ? "on" : ""}" data-act="live">🔴 Live</button></div>
    <div class="datebar">${days}<input id="date" type="date" value="${esc(state.date)}" aria-label="Pick a date"></div>
    <h2>${esc(title)}</h2>${list}
    <p class="disclaimer">Forecasts are probabilities, never certainties, and not betting advice.</p>`;
}

const bar = (p) => `<div class="probbar" role="img" aria-label="Home ${num(p.home)}%, draw ${num(p.draw)}%, away ${num(p.away)}%"><span class="p-home" style="width:${num(p.home)}%">${Math.round(num(p.home))}</span><span class="p-draw" style="width:${num(p.draw)}%">${Math.round(num(p.draw))}</span><span class="p-away" style="width:${num(p.away)}%">${Math.round(num(p.away))}</span></div>`;
const formHtml = (form) => `<div class="form">${[...String(form || "")].map((c) => `<i class="${c === "W" ? "w" : c === "L" ? "l" : "d"}">${esc(c)}</i>`).join("") || "<span class='hint'>n/a</span>"}</div>`;
const outLabel = (b, k) => (k === "draw" ? "Draw" : `${b.fixture[k].name} win`);

function teamCol(name, t, venue) {
  const v = t[venue];
  return `<div class="col"><b>${esc(name)}</b>${formHtml(t.form)}
    <span>${t.rank ? `#${num(t.rank.rank)} · ${num(t.rank.points)} pts · ` : ""}${num(t.played)} played</span>
    <span>${num(t.w)}W ${num(t.d)}D ${num(t.l)}L · goals ${num(t.gf)}-${num(t.ga)}</span>
    <span>${t.gfpg ?? "n/a"} scored · ${t.gapg ?? "n/a"} conceded per game</span>
    <span>${venue === "home" ? "At home" : "Away"}: ${num(v.w)}W ${num(v.d)}D ${num(v.l)}L</span>
    <span>Clean sheets ${num(t.cleanSheets)} · over 2.5: ${num(t.over25)}</span></div>`;
}

function logTable(name, t) {
  const rows = (t.log || []).slice().reverse().map(([date, comp, venue, opp, gf, ga]) => {
    const r = gf > ga ? "w" : gf < ga ? "l" : "d";
    return `<tr><td>${esc(date.slice(5))}</td><td>${esc(venue)} ${esc(opp)}</td><td class="${r}">${num(gf)}-${num(ga)}</td></tr>`;
  }).join("");
  return `<details><summary>${esc(name)}: all ${num(t.played)} matches this season</summary><table class="log"><tbody>${rows || "<tr><td>No finished matches yet.</td></tr>"}</tbody></table></details>`;
}

function agentBox(d) {
  if (!d.agent) {
    const running = state.agentBusy;
    return `<div class="agent"><b>Web agent</b><p class="note">${esc(state.agentMsg || (state.me.agent ? "Reads BeSoccer, LiveScore, SportyBet and the web for team news, then adjusts the pick. Takes up to a minute." : "Not connected yet. Add the ANTHROPIC_API_KEY secret to enable it."))}</p>${tg?.MainButton ? "" : `<button class="btn wide" data-act="agent" ${running || !state.me.agent ? "disabled" : ""}>${running ? "Agent is browsing…" : "Run web agent"}</button>`}</div>`;
  }
  const a = d.agent.agent;
  const links = (a.sources || []).filter((s) => String(s.url).startsWith("https://")).map((s) => {
    let host = s.url;
    try { host = new URL(s.url).hostname.replace(/^www\./, ""); } catch { /* keep url */ }
    return `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(host)}</a>`;
  }).join("");
  return `<div class="agent"><b>Web agent read ${num(a.searches)} search${a.searches === 1 ? "" : "es"}</b><p>${esc(a.summary)}</p>
    ${a.keyFactors?.length ? `<ul>${a.keyFactors.map((k) => `<li>${esc(k)}</li>`).join("")}</ul>` : ""}
    ${a.teamNews?.length ? `<h2>Team news</h2><ul>${a.teamNews.map((n) => `<li><b>${esc(n.team)}</b> ${esc(n.note)} <span class="hint">${esc(n.source)}</span></li>`).join("")}</ul>` : ""}
    ${a.marketView ? `<h2>Market view</h2><p>${esc(a.marketView)}</p>` : ""}
    ${a.dataGaps?.length ? `<p class="gaps">Not found: ${a.dataGaps.map(esc).join(" · ")}</p>` : ""}
    ${links ? `<div class="sources">${links}</div>` : ""}</div>`;
}

function matchView() {
  const d = state.data.get(state.id);
  if (state.matchError) return `<p class="error">${esc(state.matchError)}</p>`;
  if (!d) return `<p class="empty">Reading both teams' season so far…</p>`;
  const b = d.agent || d.base, f = b.final, m = b.model, fx = b.fixture;
  const injuries = (b.injuries || []).slice(0, 10).map((i) => `${esc(i.team)}: ${esc(i.player)} (${esc(i.reason || i.type || "out")})`).join("<br>");
  const h2h = b.h2h ? `${esc(fx.home.name)} ${num(b.h2h.homeWins)} wins · ${num(b.h2h.draws)} draws · ${esc(fx.away.name)} ${num(b.h2h.awayWins)} wins (last ${b.h2h.matches.length})` : "No recent meetings found.";
  const trio = (p) => `${num(p.home)} / ${num(p.draw)} / ${num(p.away)}`;
  return `<div class="verdict"><div class="match">${esc(fx.home.name)} vs ${esc(fx.away.name)}</div>
      <p class="hint">${esc(fx.league.name)}${fx.league.round ? ` · ${esc(fx.league.round)}` : ""} · ${esc(dayTime(fx.date))}</p>
      <div class="pickline">Most likely: ${esc(outLabel(b, f.outcome))} · ${esc(f.score)}</div>
      ${bar(f.probs)}<p class="legend"><span>${esc(fx.home.name)}</span><span>Draw</span><span>${esc(fx.away.name)}</span></p>
      <div class="tags"><span>${esc(f.confidence)} confidence</span><span>xG ${num(m.expectedGoals.home)}–${num(m.expectedGoals.away)}</span><span>Over 2.5: ${num(f.over25)}%</span><span>Both score: ${num(f.btts)}%</span></div>
      <p class="note">Basis: ${esc(f.basis)}</p></div>
    ${agentBox(d)}
    <h2>Season so far</h2><div class="cols">${teamCol(fx.home.name, b.teams.home, "home")}${teamCol(fx.away.name, b.teams.away, "away")}</div>
    ${logTable(fx.home.name, b.teams.home)}${logTable(fx.away.name, b.teams.away)}
    <h2>Head to head</h2><p class="note">${h2h}</p>
    ${injuries ? `<h2>Absences</h2><p class="note">${injuries}</p>` : ""}
    <h2>Other forecasts (home / draw / away)</h2>
    <p class="note">Statistical model: ${trio(m.poisson)}${b.provider ? `<br>Data provider: ${trio(b.provider.percent)}` : ""}${b.market ? `<br>Bookmaker consensus (${num(b.market.bookmakers)}): ${trio(b.market.percent)}` : ""}</p>
    ${b.warnings?.length ? `<p class="note">${b.warnings.map(esc).join("<br>")}</p>` : ""}
    <p class="disclaimer">A probability, never a certainty. Not betting advice.</p>`;
}

/* ---------- render + Telegram chrome ---------- */
function render() {
  const y = window.scrollY;
  root.innerHTML = state.view === "match" ? matchView() : homeView();
  window.scrollTo(0, state.view === "home" ? y : 0);
  syncChrome();
}

function syncChrome() {
  if (!tg) return;
  if (state.view === "match") {
    tg.BackButton?.show();
    const d = state.data.get(state.id);
    if (tg.MainButton && d && !d.agent && state.me?.agent) tg.MainButton.setParams({ text: "Run web agent", is_visible: true, is_active: !state.agentBusy });
    else tg.MainButton?.hide();
  } else {
    tg.BackButton?.hide();
    tg.MainButton?.hide();
  }
}

/* ---------- data flows ---------- */
function setPick(id, b) {
  const f = b.final;
  state.picks.set(id, `${f.outcome === "draw" ? "Draw" : f.outcome === "home" ? "Home" : "Away"} ${Math.round(f.probs[f.outcome])}%`);
}

async function loadList() {
  state.loading = true; state.error = ""; state.predictMsg = ""; render();
  try {
    const s = state.source;
    const path = s.type === "live" ? "/api/fixtures?live=1" : s.type === "team" ? `/api/team/${s.id}/next` : `/api/fixtures?league=${s.id}&date=${state.date}`;
    state.fixtures = (await api(path)).fixtures;
  } catch (e) {
    state.fixtures = null; state.error = e.message;
  }
  state.loading = false; render();
}

async function openMatch(id) {
  state.homeScroll = window.scrollY;
  state.view = "match"; state.id = id; state.matchError = ""; state.agentMsg = ""; render();
  if (state.data.has(id)) return;
  try {
    const base = await api(`/api/analysis/${id}`);
    state.data.set(id, base.agent ? { base, agent: base } : { base });
    setPick(id, base);
  } catch (e) { state.matchError = e.message; }
  render();
}

function goHome() {
  state.view = "home"; render();
  window.scrollTo(0, state.homeScroll);
}

async function runAgent(id) {
  if (state.agentBusy || !state.me?.agent) return;
  state.agentBusy = true; state.agentMsg = "Reading BeSoccer, LiveScore, SportyBet and the web… up to a minute.";
  tg?.MainButton?.showProgress?.(); render();
  try {
    const data = await api(`/api/analysis/${id}/agent`);
    state.data.get(id).agent = data; setPick(id, data); state.agentMsg = "";
    tg?.HapticFeedback?.notificationOccurred?.("success");
  } catch (e) {
    state.agentMsg = e.message;
  }
  state.agentBusy = false;
  tg?.MainButton?.hideProgress?.(); render();
}

async function predictAll() {
  const ids = (state.fixtures || []).filter((f) => UPCOMING.has(f.status)).map((f) => f.id).slice(0, 8);
  for (const [i, id] of ids.entries()) {
    if (state.data.has(id)) continue;
    state.predictMsg = `Analyzing ${i + 1} of ${ids.length}…`; render();
    try {
      const base = await api(`/api/analysis/${id}`);
      state.data.set(id, base.agent ? { base, agent: base } : { base });
      setPick(id, base);
    } catch (e) {
      state.predictMsg = `${e.message} Picks made so far are kept.`; render();
      return;
    }
  }
  state.predictMsg = ""; render();
}

async function runSearch() {
  const q = state.search.trim();
  if (q.length < 3) { state.results = { teams: [], leagues: [] }; render(); return; }
  state.searching = true; render();
  try { state.results = await api(`/api/search?q=${encodeURIComponent(q)}`); } catch (e) { state.results = null; state.error = e.message; }
  state.searching = false; render();
}

/* ---------- events ---------- */
const actions = {
  league: (d) => { state.source = state.lastLeague = { type: "league", id: Number(d.id), name: d.name }; state.results = null; loadList(); },
  live: () => { state.source = { type: "live" }; loadList(); },
  team: (d) => { state.source = { type: "team", id: Number(d.id), name: d.name }; state.results = null; loadList(); },
  date: (d) => { state.date = d.date; if (state.source.type !== "league") state.source = state.lastLeague; loadList(); },
  open: (d) => openMatch(Number(d.id)),
  predict: () => predictAll(),
  agent: () => runAgent(state.id)
};
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (el) actions[el.dataset.act]?.(el.dataset);
});
document.addEventListener("submit", (e) => {
  if (e.target.id === "search-form") { e.preventDefault(); runSearch(); }
});
document.addEventListener("input", (e) => { if (e.target.id === "q") state.search = e.target.value; });
document.addEventListener("change", (e) => {
  if (e.target.id === "date" && /^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) actions.date({ date: e.target.value });
});
tg?.BackButton?.onClick(goHome);
tg?.MainButton?.onClick(() => { if (state.view === "match") runAgent(state.id); });

/* ---------- start ---------- */
async function init() {
  if (!tg?.initData) { root.innerHTML = gate("Open this from Telegram", "Use the Forecasts button in your bot chat."); return; }
  try {
    state.me = await api("/api/me");
  } catch (e) {
    root.innerHTML = gate(e.message, e.userId ? `Your Telegram user ID is ${e.userId}.` : "");
    return;
  }
  const first = state.me.leagues[0];
  if (!first) { root.innerHTML = gate("No competitions configured", "Set the DEFAULT_LEAGUES variable on the Worker."); return; }
  state.source = state.lastLeague = { type: "league", id: first.id, name: first.name };
  loadList();
}
init();
