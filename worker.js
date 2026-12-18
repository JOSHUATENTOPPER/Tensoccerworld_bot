// Football forecast agent for Telegram. One file, runs on Cloudflare Workers.
// Secrets: TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET, API_FOOTBALL_KEY, ANTHROPIC_API_KEY, ALLOWED_USER_IDS
// Optional: KV binding CACHE, variables TIMEZONE, DEFAULT_LEAGUES, AGENT_DAILY_LIMIT, ANTHROPIC_MODEL
const FOOTBALL_API = "https://v3.football.api-sports.io";
const ANTHROPIC_API = "https://api.anthropic.com/v1/messages";
const FINISHED = ["FT", "AET", "PEN"];
const OUTCOMES = ["home", "draw", "away"];

/* ---------- small helpers ---------- */
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });
}
function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, extra });
}
const validId = (v) => /^\d{1,12}$/.test(v || "");
const validSeason = (v) => /^\d{4}$/.test(v || "");
const validDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "") &&
  !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
  new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round1 = (x) => Math.round(x * 10) / 10;
const str = (v, n = 300) => (typeof v === "string" ? v.trim().slice(0, n) : "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------- cache: KV when bound (recommended), Cache API otherwise ---------- */
const cacheUrl = (key) => new Request(`https://cache.tensoccer.invalid/${encodeURIComponent(key)}`);
async function cacheGet(env, key) {
  try {
    if (env.CACHE) return await env.CACHE.get(key, "json");
    const hit = await caches.default.match(cacheUrl(key));
    return hit ? await hit.json() : null;
  } catch { return null; }
}
async function cachePut(env, key, value, ttl) {
  try {
    if (env.CACHE) return await env.CACHE.put(key, JSON.stringify(value), { expirationTtl: Math.max(60, ttl) });
    await caches.default.put(cacheUrl(key), Response.json(value, { headers: { "Cache-Control": `public, max-age=${ttl}` } }));
  } catch { /* caching is best effort */ }
}

/* ---------- API-Football ---------- */
async function fetchJson(url, headers, secretsToRedact = []) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Data provider returned HTTP ${response.status}.`);
  const payload = await response.json();
  if (payload.errors && Object.keys(payload.errors).length) {
    const details = Object.entries(payload.errors).map(([field, value]) => {
      let message = typeof value === "string" ? value : JSON.stringify(value);
      for (const secret of secretsToRedact) if (secret) message = message.split(secret).join("[redacted]");
      return `${field}: ${message}`;
    }).join("; ").slice(0, 500);
    const error = new Error(`Data provider rejected the request: ${details}`);
    error.providerErrors = payload.errors;
    throw error;
  }
  return payload;
}

function footballTtl(p) {
  if (p.includes("live=")) return 30;
  if (p.startsWith("/leagues")) return 21600;
  if (p.startsWith("/fixtures/headtohead")) return 21600;
  if (p.startsWith("/standings") || p.includes("team=")) return 3600;
  if (p.startsWith("/injuries")) return 900;
  if (p.startsWith("/predictions") || p.startsWith("/odds")) return 600;
  if (p.startsWith("/fixtures?id=")) return 120;
  return 180;
}

async function football(path, env, ttl) {
  if (!env.API_FOOTBALL_KEY) throw httpError(503, "Football data is not connected yet. Add the API_FOOTBALL_KEY secret to the Worker.");
  const key = `fb:${path}`;
  const hit = await cacheGet(env, key);
  if (hit) {
    if (hit.__error) throw httpError(429, hit.__error);
    return hit;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      const payload = await fetchJson(`${FOOTBALL_API}${path}`, { "x-apisports-key": env.API_FOOTBALL_KEY }, [env.API_FOOTBALL_KEY]);
      await cachePut(env, key, payload, ttl ?? footballTtl(path));
      return payload;
    } catch (error) {
      const perMinute = error.providerErrors?.rateLimit;
      if (perMinute && attempt === 0) { await sleep(6500); continue; }
      if (perMinute || error.providerErrors?.requests) await cachePut(env, key, { __error: error.message }, 60);
      throw error;
    }
  }
}

/* ---------- prediction model ---------- */
const finishedMatch = (f) => FINISHED.includes(f.fixture?.status?.short);
const letter = (m) => (m.gf > m.ga ? "W" : m.gf < m.ga ? "L" : "D");

// Every finished match of one team this season, before kickoff, 90-minute score.
function teamMatches(payload, teamId, kickoff, skipId) {
  return (payload?.response || [])
    .filter((f) => f.fixture.id !== skipId && Date.parse(f.fixture.date) < kickoff && finishedMatch(f))
    .sort((a, b) => Date.parse(a.fixture.date) - Date.parse(b.fixture.date))
    .map((f) => {
      const home = f.teams.home.id === teamId, ft = f.score?.fulltime || {};
      const hg = ft.home ?? f.goals?.home, ag = ft.away ?? f.goals?.away;
      return {
        date: f.fixture.date.slice(0, 10), comp: f.league?.name || "", home,
        opp: home ? f.teams.away.name : f.teams.home.name, oppId: home ? f.teams.away.id : f.teams.home.id,
        gf: home ? hg : ag, ga: home ? ag : hg
      };
    })
    .filter((m) => m.gf != null && m.ga != null);
}

function summarize(ms) {
  const blank = () => ({ p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0 });
  const s = { played: ms.length, w: 0, d: 0, l: 0, gf: 0, ga: 0, cleanSheets: 0, btts: 0, over25: 0, home: blank(), away: blank() };
  for (const m of ms) {
    const r = letter(m).toLowerCase(), v = m.home ? s.home : s.away;
    s[r]++; v[r]++; v.p++;
    s.gf += m.gf; s.ga += m.ga; v.gf += m.gf; v.ga += m.ga;
    if (!m.ga) s.cleanSheets++;
    if (m.gf && m.ga) s.btts++;
    if (m.gf + m.ga > 2) s.over25++;
  }
  s.ppg = s.played ? +((3 * s.w + s.d) / s.played).toFixed(2) : null;
  s.gfpg = s.played ? +(s.gf / s.played).toFixed(2) : null;
  s.gapg = s.played ? +(s.ga / s.played).toFixed(2) : null;
  s.form = ms.slice(-6).map(letter).join("");
  return s;
}

// League table -> scoring environment and each team's attack/defence relative to average.
function parseStandings(payload) {
  const rows = (payload?.response?.[0]?.league?.standings || []).flat().filter((r) => r?.team?.id);
  if (rows.length < 4) return null;
  let hGF = 0, hP = 0, aGF = 0, aP = 0;
  for (const r of rows) {
    hGF += r.home?.goals?.for || 0; hP += r.home?.played || 0;
    aGF += r.away?.goals?.for || 0; aP += r.away?.played || 0;
  }
  const muHome = (hGF + 30 * 1.5) / (hP + 30), muAway = (aGF + 30 * 1.2) / (aP + 30);
  const mu = (muHome + muAway) / 2, ratios = new Map(), table = new Map();
  for (const r of rows) {
    const p = r.all?.played || 0, gf = r.all?.goals?.for || 0, ga = r.all?.goals?.against || 0;
    ratios.set(r.team.id, { att: ((gf + 3 * mu) / (p + 3)) / mu, def: ((ga + 3 * mu) / (p + 3)) / mu });
    table.set(r.team.id, { rank: r.rank, points: r.points, played: p, gd: r.goalsDiff, form: r.form || "" });
  }
  return { muHome, muAway, ratios, table };
}

// Opponent-adjusted, recency-weighted attack/defence, shrunk toward average.
function rate(matches, ratios, muHome, muAway) {
  const inLeague = ratios ? matches.filter((m) => ratios.has(m.oppId)) : matches;
  const src = inLeague.length >= 3 ? inLeague : matches;
  let w = 0, a = 0, d = 0;
  src.forEach((m, i) => {
    const wt = Math.pow(0.5, (src.length - 1 - i) / 10); // half-life of 10 matches
    const o = ratios?.get(m.oppId) || { att: 1, def: 1 };
    a += wt * m.gf / ((m.home ? muHome : muAway) * Math.max(o.def, 0.4));
    d += wt * m.ga / ((m.home ? muAway : muHome) * Math.max(o.att, 0.4));
    w += wt;
  });
  return { att: (a + 3) / (w + 3), def: (d + 3) / (w + 3), n: src.length };
}

// Poisson scoreline grid with a Dixon-Coles low-score correction.
function poisson(lh, la) {
  const N = 9, rho = -0.06, cells = [];
  const pmf = (l) => { const p = [Math.exp(-l)]; for (let k = 1; k < N; k++) p[k] = p[k - 1] * l / k; return p; };
  const ph = pmf(lh), pa = pmf(la);
  let total = 0;
  for (let h = 0; h < N; h++) for (let a = 0; a < N; a++) {
    let p = ph[h] * pa[a];
    if (h === 0 && a === 0) p *= 1 - lh * la * rho;
    else if (h === 0 && a === 1) p *= 1 + lh * rho;
    else if (h === 1 && a === 0) p *= 1 + la * rho;
    else if (h === 1 && a === 1) p *= 1 - rho;
    cells.push({ h, a, p }); total += p;
  }
  const out = { home: 0, draw: 0, away: 0, over25: 0, btts: 0 }, best = {};
  for (const c of cells) {
    c.p /= total;
    const k = c.h > c.a ? "home" : c.h < c.a ? "away" : "draw";
    out[k] += c.p;
    if (c.h + c.a > 2) out.over25 += c.p;
    if (c.h && c.a) out.btts += c.p;
    if (!best[k] || c.p > best[k].p) best[k] = c;
  }
  out.bestScore = Object.fromEntries(Object.entries(best).map(([k, c]) => [k, `${c.h}-${c.a}`]));
  out.top = [...cells].sort((x, y) => y.p - x.p).slice(0, 5).map((c) => ({ score: `${c.h}-${c.a}`, p: round1(c.p * 100) }));
  return out;
}

function normalize(p) {
  if (!p || !OUTCOMES.every((k) => Number.isFinite(p[k]) && p[k] >= 0)) return null;
  const s = p.home + p.draw + p.away;
  return s > 0 ? { home: p.home / s, draw: p.draw / s, away: p.away / s } : null;
}
function blend(parts) {
  const out = { home: 0, draw: 0, away: 0 };
  let tw = 0;
  for (const [p, w] of parts) {
    if (!p) continue;
    for (const k of OUTCOMES) out[k] += p[k] * w;
    tw += w;
  }
  return { home: out.home / tw, draw: out.draw / tw, away: out.away / tw };
}
const toPct = (p) => {
  const out = { home: round1(p.home * 100), draw: round1(p.draw * 100) };
  out.away = round1(100 - out.home - out.draw);
  return out;
};
const topOutcome = (p) => OUTCOMES.reduce((a, b) => (p[b] > p[a] ? b : a));

function marketProbs(payload) {
  const acc = { home: 0, draw: 0, away: 0 };
  let n = 0;
  for (const b of payload?.response?.[0]?.bookmakers || []) {
    const bet = (b.bets || []).find((x) => x.id === 1);
    if (!bet) continue;
    const o = Object.fromEntries((bet.values || []).map((v) => [v.value, parseFloat(v.odd)]));
    if (!(o.Home > 1 && o.Draw > 1 && o.Away > 1)) continue;
    const inv = { home: 1 / o.Home, draw: 1 / o.Draw, away: 1 / o.Away };
    const s = inv.home + inv.draw + inv.away;
    for (const k of OUTCOMES) acc[k] += inv[k] / s; // remove the bookmaker margin
    n++;
  }
  return n ? { ...normalize(acc), bookmakers: n } : null;
}

function confidenceOf(minN, p) {
  const top = Math.max(p.home, p.draw, p.away);
  if (minN < 6 || top < 0.42) return "low";
  if (minN >= 12 && top >= 0.55) return "high";
  return "medium";
}

function summarizeH2H(payload, homeId) {
  const rows = (payload?.response || []).filter(finishedMatch)
    .sort((a, b) => Date.parse(b.fixture.date) - Date.parse(a.fixture.date)).slice(0, 8);
  const t = { homeWins: 0, draws: 0, awayWins: 0 }, matches = [];
  for (const f of rows) {
    const ft = f.score?.fulltime || {}, hg = ft.home ?? f.goals?.home, ag = ft.away ?? f.goals?.away;
    if (hg == null || ag == null) continue;
    const mine = f.teams.home.id === homeId ? hg : ag, theirs = f.teams.home.id === homeId ? ag : hg;
    if (mine > theirs) t.homeWins++; else if (mine < theirs) t.awayWins++; else t.draws++;
    matches.push([f.fixture.date.slice(0, 10), f.teams.home.name, hg, ag, f.teams.away.name]);
  }
  return matches.length ? { ...t, matches } : null;
}

async function buildBaseline(id, env) {
  const fx = (await football(`/fixtures?id=${id}`, env, 120)).response?.[0];
  if (!fx) throw httpError(404, "Fixture not found.");
  const { teams, league, fixture } = fx, season = league.season, kickoff = Date.parse(fixture.date);
  const warnings = [];
  const opt = (name, promise) => promise.catch((e) => { warnings.push(`${name} unavailable: ${e.message}`.slice(0, 200)); return null; });
  const [hHist, aHist, standingsP, h2hP, injP, predP, oddsP] = await Promise.all([
    football(`/fixtures?team=${teams.home.id}&season=${season}&status=FT-AET-PEN`, env),
    football(`/fixtures?team=${teams.away.id}&season=${season}&status=FT-AET-PEN`, env),
    opt("League table", football(`/standings?league=${league.id}&season=${season}`, env)),
    opt("Head-to-head", football(`/fixtures/headtohead?h2h=${teams.home.id}-${teams.away.id}&status=FT-AET-PEN&last=10`, env)),
    opt("Injuries", football(`/injuries?fixture=${id}`, env)),
    opt("Provider forecast", football(`/predictions?fixture=${id}`, env)),
    opt("Bookmaker odds", football(`/odds?fixture=${id}&bet=1`, env))
  ]);

  const hm = teamMatches(hHist, teams.home.id, kickoff, fixture.id);
  const am = teamMatches(aHist, teams.away.id, kickoff, fixture.id);
  const st = parseStandings(standingsP);
  let muHome, muAway;
  if (st) ({ muHome, muAway } = st);
  else {
    const all = [...hm, ...am];
    const mu = all.length ? all.reduce((s, m) => s + m.gf + m.ga, 0) / (2 * all.length) : 1.35;
    muHome = mu * 1.12; muAway = mu * 0.88;
    warnings.push("No league table for this competition, so opponent strength was not adjusted.");
  }
  const rh = rate(hm, st?.ratios, muHome, muAway), ra = rate(am, st?.ratios, muHome, muAway);
  const lh = clamp(muHome * rh.att * ra.def, 0.2, 4.5), la = clamp(muAway * ra.att * rh.def, 0.2, 4.5);
  const pois = poisson(lh, la);
  const minN = Math.min(rh.n, ra.n);
  if (minN < 5) warnings.push("Very few finished matches this season for one team, so the statistics are weak and lean on the market.");

  const pr = predP?.response?.[0]?.predictions;
  const pn = (s) => parseFloat(String(s ?? "").replace("%", "")) / 100;
  const provider = pr?.percent ? normalize({ home: pn(pr.percent.home), draw: pn(pr.percent.draw), away: pn(pr.percent.away) }) : null;
  const market = marketProbs(oddsP);
  const wModel = minN < 5 ? 0.35 : 0.55;
  const blended = blend([[normalize(pois), wModel], [provider, 0.15], [market, 0.3]]);
  const outcome = topOutcome(blended);

  const injuries = (injP?.response || []).slice(0, 24).map((i) => ({
    team: i.team?.name, player: i.player?.name, type: i.player?.type, reason: i.player?.reason
  }));
  const log = (ms) => ms.map((m) => [m.date, m.comp, m.home ? "H" : "A", m.opp, m.gf, m.ga]);

  return {
    fixture: {
      id: fixture.id, date: fixture.date, status: fixture.status?.short, venue: fixture.venue?.name || null,
      league: { id: league.id, name: league.name, country: league.country, season, round: league.round },
      home: { id: teams.home.id, name: teams.home.name }, away: { id: teams.away.id, name: teams.away.name }
    },
    teams: {
      home: { ...summarize(hm), log: log(hm), rank: st?.table.get(teams.home.id) || null },
      away: { ...summarize(am), log: log(am), rank: st?.table.get(teams.away.id) || null }
    },
    h2h: summarizeH2H(h2hP, teams.home.id),
    injuries,
    provider: provider && { percent: toPct(provider), advice: str(pr?.advice, 200) },
    market: market && { percent: toPct(market), bookmakers: market.bookmakers },
    model: {
      expectedGoals: { home: +lh.toFixed(2), away: +la.toFixed(2) },
      poisson: toPct(pois), blended, over25: pois.over25, btts: pois.btts,
      topScores: pois.top, bestScore: pois.bestScore, sampleSize: { home: rh.n, away: ra.n },
      weights: { model: wModel, provider: provider ? 0.15 : 0, market: market ? 0.3 : 0 }
    },
    final: {
      probs: toPct(blended), outcome, score: pois.bestScore[outcome],
      over25: round1(pois.over25 * 100), btts: round1(pois.btts * 100),
      confidence: confidenceOf(minN, blended), basis: "statistics"
    },
    warnings, generatedAt: new Date().toISOString()
  };
}

/* ---------- web agent (Anthropic API + web_search tool) ---------- */
async function agentBudget(env) {
  if (!env.CACHE) return;
  const limit = Number(env.AGENT_DAILY_LIMIT || 40);
  const key = `agent-count:${new Date().toISOString().slice(0, 10)}`;
  const used = Number(await env.CACHE.get(key)) || 0;
  if (used >= limit) throw httpError(429, `Daily web-agent limit of ${limit} runs reached. It resets at 00:00 UTC.`);
  await env.CACHE.put(key, String(used + 1), { expirationTtl: 172800 });
}

async function callAnthropic(env, { system, user, domains, maxUses, maxTokens }) {
  const tool = { type: "web_search_20250305", name: "web_search", max_uses: maxUses };
  if (domains) tool.allowed_domains = domains;
  const messages = [{ role: "user", content: user }];
  const sources = new Map();
  let searches = 0;
  for (let turn = 0; turn < 4; turn++) {
    const res = await fetch(ANTHROPIC_API, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: maxTokens, system, messages, tools: [tool] }),
      signal: AbortSignal.timeout(100000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw httpError(502, `Web agent request failed (HTTP ${res.status}): ${str(data.error?.message, 200) || "no details"}`);
    for (const b of data.content || []) {
      if (b.type === "server_tool_use") searches++;
      if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
        for (const r of b.content) if (r.url?.startsWith("https://")) sources.set(r.url, { title: str(r.title, 140), url: r.url });
      }
    }
    if (data.stop_reason === "pause_turn") { messages.push({ role: "assistant", content: data.content }); continue; }
    const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
    return { text, sources: [...sources.values()], searches };
  }
  throw httpError(504, "The web agent did not finish in time. Try again.");
}

function extractJson(text) {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b <= a) throw httpError(502, "The web agent returned an unreadable answer. Try again.");
  try { return JSON.parse(text.slice(a, b + 1)); } catch { throw httpError(502, "The web agent returned an unreadable answer. Try again."); }
}

const AGENT_SYSTEM = `You are a football research analyst working inside a Telegram bot. You receive a statistical baseline built from each team's full-season results, league table, head-to-head, injuries and bookmaker/provider probabilities. Use web_search to check what the numbers cannot see, then return an adjusted forecast.
Search plan (at most 4 searches): (1) besoccer.com preview, form, lineups or news for this fixture; (2) livescore.com match page, lineups, form or head-to-head; (3) sportybet.com odds, market view or predictions for the match; (4) one or two general web searches for confirmed team news: injuries, suspensions, expected lineups, rotation, motivation, travel, weather. Prefer items from the last 7 days.
Rules: never invent facts, injuries, lineups or odds; report only what search results show. If a site yields nothing useful, name it in data_gaps. Start from the baseline and move probabilities only with concrete evidence; with none, return the baseline unchanged. The maximum shift is 12 percentage points per outcome. Never express certainty, never give stakes or betting instructions. Write in your own words.
Reply with ONE JSON object and nothing else: {"probabilities":{"home":0-100,"draw":0-100,"away":0-100},"over_2_5":0-100,"btts":0-100,"summary":"2-3 sentences on the most likely outcome and why","key_factors":["max 5 short strings"],"team_news":[{"team":"name","note":"short","source":"domain"}],"market_view":"one sentence or null","data_gaps":["short strings"]}`;

function agentBrief(b) {
  const t = (x) => ({ played: x.played, record: `${x.w}W-${x.d}D-${x.l}L`, goals: `${x.gf}-${x.ga}`, ppg: x.ppg, form: x.form, table: x.rank });
  return JSON.stringify({
    baseline_pct: b.final.probs, expected_goals: b.model.expectedGoals, over_2_5_pct: b.final.over25, btts_pct: b.final.btts,
    home_season: t(b.teams.home), away_season: t(b.teams.away),
    h2h: b.h2h && { homeWins: b.h2h.homeWins, draws: b.h2h.draws, awayWins: b.h2h.awayWins },
    known_injuries: b.injuries.slice(0, 12), provider_pct: b.provider?.percent || null, bookmaker_consensus_pct: b.market?.percent || null
  });
}

async function runWebAgent(base, env) {
  const f = base.fixture;
  const user = `Today is ${new Date().toISOString().slice(0, 10)}. Fixture: ${f.home.name} (home) vs ${f.away.name} (away), ${f.league.name} (${f.league.country}), ${f.league.round}, kickoff ${f.date}${f.venue ? `, ${f.venue}` : ""}.\nStatistical baseline and data:\n${agentBrief(base)}`;
  const { text, sources, searches } = await callAnthropic(env, { system: AGENT_SYSTEM, user, maxUses: 4, maxTokens: 1600 });
  const ag = extractJson(text);

  // The model may only nudge the numbers: clamp to +/-12 points, renormalise, derive the label ourselves.
  const b = base.model.blended, raw = {};
  for (const k of OUTCOMES) {
    const v = Number(ag.probabilities?.[k]);
    raw[k] = clamp(Number.isFinite(v) ? v / 100 : b[k], Math.max(0, b[k] - 0.12), Math.min(1, b[k] + 0.12));
  }
  const p = normalize(raw) || b, outcome = topOutcome(p);
  const nudge = (v, basePct) => { const n = Number(v); return round1(Number.isFinite(n) ? clamp(n, basePct - 10, basePct + 10) : basePct); };
  const arr = (v, n, fn) => (Array.isArray(v) ? v.slice(0, n).map(fn).filter(Boolean) : []);
  return {
    ...base,
    final: {
      ...base.final, probs: toPct(p), outcome, score: base.model.bestScore[outcome],
      over25: clamp(nudge(ag.over_2_5, base.final.over25), 0, 100), btts: clamp(nudge(ag.btts, base.final.btts), 0, 100),
      basis: "statistics + web agent"
    },
    agent: {
      summary: str(ag.summary, 600),
      keyFactors: arr(ag.key_factors, 5, (s) => str(s, 200)),
      teamNews: arr(ag.team_news, 8, (n) => (n && str(n.note, 240) ? { team: str(n.team, 60), note: str(n.note, 240), source: str(n.source, 60) } : null)),
      marketView: str(ag.market_view, 240) || null,
      dataGaps: arr(ag.data_gaps, 6, (s) => str(s, 160)),
      sources: sources.slice(0, 14), searches, generatedAt: new Date().toISOString()
    }
  };
}


/* ====================== Telegram bot ====================== */
const LEAGUE_NAMES = { 39: "Premier League", 140: "La Liga", 135: "Serie A", 78: "Bundesliga", 61: "Ligue 1", 2: "Champions League", 3: "Europa League" };
const LIVE = new Set(["1H", "2H", "HT", "ET", "BT", "P", "LIVE", "INT", "SUSP"]);
const DONE = new Set(["FT", "AET", "PEN"]);
const HELP = `⚽ <b>Football forecasts</b>
I read each team's season so far, the table, head-to-head, injuries and bookmaker odds, then my web agent checks BeSoccer, LiveScore, SportyBet and the web for team news.

/app – open the forecasts mini app
/today – pick a competition for today
/today tomorrow – or a date like 2026-12-20
/live – matches in play now
/match arsenal – next matches of a team (or just type the name)
/league bundesliga – find a competition

Forecasts are probabilities, never certainties, and not betting advice.`;

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const tzOf = (env) => env.TIMEZONE || "UTC";
function fmtTime(iso, tz) {
  try { return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(new Date(iso)); } catch { return String(iso).slice(11, 16); }
}
function fmtDateTime(iso, tz) {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)) + (tz === "UTC" ? " UTC" : "");
  } catch { return String(iso); }
}
function todayIn(tz, offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 864e5);
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); } catch { return d.toISOString().slice(0, 10); }
}
const cleanQuery = (s) => String(s || "").replace(/[^\p{L}\p{N} ]/gu, "").trim().slice(0, 40);

/* ---- Telegram API ---- */
async function tg(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
  });
  return res.json().catch(() => ({ ok: false }));
}
const withMarkup = (m) => (m ? { reply_markup: m } : {});
const send = (env, chat_id, text, markup) => tg(env, "sendMessage", { chat_id, text: text.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true, ...withMarkup(markup) });
const edit = (env, chat_id, message_id, text, markup) => tg(env, "editMessageText", { chat_id, message_id, text: text.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true, ...withMarkup(markup) });
const btn = (text, data) => ({ text: String(text).slice(0, 60), callback_data: data });
const kb = (rows) => ({ inline_keyboard: rows });

// Shows a status message, runs the job, then replaces the status with the result (or the error).
async function working(env, chat, label, job) {
  const sent = await send(env, chat, `⏳ ${esc(label)}`);
  const id = sent?.result?.message_id;
  try {
    const { text, markup } = await job();
    if (id) await edit(env, chat, id, text, markup); else await send(env, chat, text, markup);
  } catch (e) {
    const msg = `⚠ ${esc(String(e.message || "Something went wrong.").slice(0, 400))}`;
    if (id) await edit(env, chat, id, msg); else await send(env, chat, msg);
  }
}

/* ---- formatting ---- */
const outLabel = (b, k) => (k === "draw" ? "Draw" : `${b.fixture[k].name} win`);
const bar10 = (p) => { const n = clamp(Math.round(p / 10), 0, 10); return "▰".repeat(n) + "▱".repeat(10 - n); };
const probLines = (b) => OUTCOMES.map((k) => `${bar10(b.final.probs[k])} ${b.final.probs[k]}% ${esc(k === "draw" ? "Draw" : b.fixture[k].name)}`).join("\n");
const recLine = (name, t) => `<b>${esc(name)}</b>  <code>${esc(t.form || "n/a")}</code>\n${t.played} played: ${t.w}W ${t.d}D ${t.l}L · goals ${t.gf}-${t.ga}${t.rank ? ` · #${t.rank.rank} (${t.rank.points} pts)` : ""}`;
function fit(parts, limit = 3900) {
  let out = "";
  for (const p of parts) { if ((out ? out.length + 2 : 0) + p.length > limit) break; out += (out ? "\n\n" : "") + p; }
  return out;
}

function formatAnalysis(b, tz) {
  const f = b.fixture, fin = b.final, m = b.model, t = b.teams;
  const parts = [
    `⚽ <b>${esc(f.home.name)} vs ${esc(f.away.name)}</b>\n${esc(f.league.name)}${f.league.round ? ` · ${esc(f.league.round)}` : ""}\n🕒 ${esc(fmtDateTime(f.date, tz))}${f.venue ? ` · ${esc(f.venue)}` : ""}`,
    `🎯 <b>Most likely: ${esc(outLabel(b, fin.outcome))}</b> (around ${esc(fin.score)})\nConfidence: ${esc(fin.confidence)} · ${esc(fin.basis)}\n${probLines(b)}\nExpected goals ${m.expectedGoals.home}–${m.expectedGoals.away} · Over 2.5: ${fin.over25}% · Both score: ${fin.btts}%`,
    `📊 <b>Season so far</b>\n${recLine(f.home.name, t.home)}\nAt home: ${t.home.home.w}W ${t.home.home.d}D ${t.home.home.l}L\n\n${recLine(f.away.name, t.away)}\nAway: ${t.away.away.w}W ${t.away.away.d}D ${t.away.away.l}L`
  ];
  if (b.h2h) parts.push(`🤝 <b>Head to head</b> (last ${b.h2h.matches.length}): ${esc(f.home.name)} ${b.h2h.homeWins} · draws ${b.h2h.draws} · ${esc(f.away.name)} ${b.h2h.awayWins}`);
  if (b.injuries?.length) parts.push(`🩹 <b>Absences</b>\n${b.injuries.slice(0, 8).map((i) => `${esc(i.team)}: ${esc(i.player)} (${esc(i.reason || i.type || "out")})`).join("\n")}`);
  const other = [];
  const trio = (p) => `${p.home}% / ${p.draw}% / ${p.away}%`;
  other.push(`Statistical model: ${trio(m.poisson)}`);
  if (b.provider) other.push(`Data provider: ${trio(b.provider.percent)}`);
  if (b.market) other.push(`Bookmaker consensus (${b.market.bookmakers}): ${trio(b.market.percent)}`);
  parts.push(`📈 <b>Other forecasts</b> (home / draw / away)\n${other.join("\n")}`);
  if (b.warnings?.length) parts.push(`⚠ ${b.warnings.slice(0, 3).map(esc).join("\n⚠ ")}`);
  parts.push("<i>A probability, never a certainty. Not betting advice.</i>");
  return fit(parts);
}

function formatAgent(b) {
  const a = b.agent, fin = b.final, host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };
  const parts = [
    `🌐 <b>Web-checked pick: ${esc(outLabel(b, fin.outcome))}</b> (around ${esc(fin.score)})\nConfidence: ${esc(fin.confidence)}\n${probLines(b)}\nOver 2.5: ${fin.over25}% · Both score: ${fin.btts}%`,
    esc(a.summary)
  ];
  if (a.keyFactors?.length) parts.push(`<b>Key factors</b>\n${a.keyFactors.map((k) => `• ${esc(k)}`).join("\n")}`);
  if (a.teamNews?.length) parts.push(`<b>Team news</b>\n${a.teamNews.map((n) => `• <b>${esc(n.team)}</b>: ${esc(n.note)}${n.source ? ` (${esc(n.source)})` : ""}`).join("\n")}`);
  if (a.marketView) parts.push(`<b>Market view</b>\n${esc(a.marketView)}`);
  if (a.dataGaps?.length) parts.push(`<i>Not found: ${a.dataGaps.map(esc).join(" · ")}</i>`);
  const links = (a.sources || []).slice(0, 6).map((s) => `<a href="${esc(s.url)}">${esc(host(s.url))}</a>`).join(" · ");
  if (links) parts.push(`Sources read (${a.searches} searches): ${links}`);
  parts.push("<i>A probability, never a certainty. Not betting advice.</i>");
  return fit(parts);
}

function formatLogs(b) {
  return [[b.fixture.home, b.teams.home], [b.fixture.away, b.teams.away]].map(([team, t]) => {
    const rows = t.log.slice().reverse().slice(0, 60).map(([d, , v, opp, gf, ga]) => `${d.slice(5)} ${v} ${esc(opp)} ${gf}-${ga} ${gf > ga ? "✅" : gf < ga ? "❌" : "➖"}`);
    return fit([`📅 <b>${esc(team.name)}</b>: ${t.played} finished matches this season, newest first`, rows.join("\n") || "No finished matches yet."]);
  });
}

function fixtureLabel(f, tz) {
  const s = f.fixture.status?.short, g = f.goals || {};
  const pre = DONE.has(s) ? `FT ${g.home}-${g.away}` : LIVE.has(s) ? `🔴 ${f.fixture.status.elapsed || ""}' ${g.home ?? 0}-${g.away ?? 0}` : fmtTime(f.fixture.date, tz);
  return `${pre} ${f.teams.home.name} v ${f.teams.away.name}`;
}

/* ---- data helpers ---- */
async function getBase(id, env, refresh) {
  const key = `base:${id}`;
  const hit = refresh ? null : await cacheGet(env, key);
  if (hit) return hit;
  const base = await buildBaseline(id, env);
  await cachePut(env, key, base, 600);
  return base;
}
async function leagueFixtures(env, leagueId, date) {
  const [y, mo] = date.split("-").map(Number), s1 = mo >= 7 ? y : y - 1;
  for (const s of [s1, s1 === y ? y - 1 : y]) {
    const r = await football(`/fixtures?date=${date}&league=${leagueId}&season=${s}`, env);
    if (r.response?.length) return r.response;
  }
  return [];
}
const leagueIds = (env) => String(env.DEFAULT_LEAGUES || "39,140,135,78,61,2,3").split(",").map((x) => x.trim()).filter(validId);

/* ---- screens ---- */
async function showToday(env, chat, date) {
  const rows = [];
  const ids = leagueIds(env);
  for (let i = 0; i < ids.length; i += 2) rows.push(ids.slice(i, i + 2).map((id) => btn(LEAGUE_NAMES[id] || `League ${id}`, `L:${id}:${date}`)));
  rows.push([btn("🔴 Live now", "V")]);
  await send(env, chat, `📅 <b>${esc(date)}</b>\nPick a competition, or type a team name.`, kb(rows));
}

async function leagueDay(env, chat, leagueId, date) {
  const tz = tzOf(env), name = LEAGUE_NAMES[leagueId] || `League ${leagueId}`;
  await working(env, chat, `Loading ${name} fixtures…`, async () => {
    const fx = await leagueFixtures(env, leagueId, date);
    const back = [btn("◀ Competitions", `D:${date}`)];
    if (!fx.length) return { text: `No ${esc(name)} fixtures on ${esc(date)}.`, markup: kb([back]) };
    const rows = fx.slice(0, 20).map((f) => [btn(fixtureLabel(f, tz), `A:${f.fixture.id}`)]);
    if (fx.some((f) => ["NS", "TBD"].includes(f.fixture.status?.short))) rows.push([btn("📋 Predict all upcoming (statistics)", `Z:${leagueId}:${date}`)]);
    rows.push(back);
    return { text: `🏟 <b>${esc(name)}</b> · ${esc(date)}\nTap a match for its forecast.`, markup: kb(rows) };
  });
}

async function showLive(env, chat) {
  const tz = tzOf(env), wanted = new Set(leagueIds(env));
  await working(env, chat, "Checking live matches…", async () => {
    const fx = ((await football("/fixtures?live=all", env)).response || []).filter((f) => wanted.has(String(f.league?.id)));
    if (!fx.length) return { text: "No live matches in your competitions right now.", markup: kb([[btn("📅 Today", `D:${todayIn(tz)}`)]]) };
    return { text: "🔴 <b>Live now</b>", markup: kb(fx.slice(0, 20).map((f) => [btn(fixtureLabel(f, tz), `A:${f.fixture.id}`)])) };
  });
}

async function showAnalysis(env, chat, id) {
  const tz = tzOf(env);
  await working(env, chat, "Reading both teams' season so far…", async () => {
    const b = (await cacheGet(env, `agent:${id}`)) || (await getBase(id, env, false));
    return { text: formatAnalysis(b, tz), markup: kb([[btn(b.agent ? "🌐 Re-open web agent" : "🌐 Run web agent", `G:${id}`), btn("📅 Season log", `S:${id}`)]]) };
  });
}

async function runAgentFor(env, chat, id) {
  if (!env.ANTHROPIC_API_KEY) { await send(env, chat, "⚠ The web agent isn't connected yet. Add the ANTHROPIC_API_KEY secret to the Worker."); return; }
  await working(env, chat, "Web agent is reading BeSoccer, LiveScore, SportyBet and the web… up to a minute", async () => {
    let result = await cacheGet(env, `agent:${id}`);
    if (!result) {
      const base = await getBase(id, env, false);
      await agentBudget(env);
      result = await runWebAgent(base, env);
      await cachePut(env, `agent:${id}`, result, 2700);
    }
    return { text: formatAgent(result), markup: kb([[btn("📅 Season log", `S:${id}`)]]) };
  });
}

async function showLogs(env, chat, id) {
  try {
    for (const text of formatLogs(await getBase(id, env, false))) await send(env, chat, text);
  } catch (e) { await send(env, chat, `⚠ ${esc(String(e.message).slice(0, 300))}`); }
}

async function analyzeAll(env, chat, leagueId, date) {
  const sent = await send(env, chat, "⏳ Analyzing the upcoming matches…");
  const mid = sent?.result?.message_id, lines = [], rows = [];
  let text;
  try {
    const up = (await leagueFixtures(env, leagueId, date)).filter((f) => ["NS", "TBD"].includes(f.fixture.status?.short)).slice(0, 8);
    if (!up.length) throw httpError(404, "No upcoming matches to analyze in that list.");
    for (const [i, f] of up.entries()) {
      const name = `${f.teams.home.name} v ${f.teams.away.name}`;
      try {
        const b = await getBase(String(f.fixture.id), env, false);
        lines.push(`${i + 1}. <b>${esc(name)}</b>\n    ${esc(outLabel(b, b.final.outcome))} · ${esc(b.final.score)} · ${b.final.probs[b.final.outcome]}% · ${esc(b.final.confidence)} confidence`);
        rows.push([btn(`${i + 1}. ${name}`, `A:${f.fixture.id}`)]);
      } catch (e) {
        lines.push(`${i + 1}. ${esc(name)}: ⚠ ${esc(String(e.message).slice(0, 140))}`);
        break;
      }
      if (mid) await edit(env, chat, mid, `⏳ Analyzed ${i + 1} of ${up.length}…`);
    }
    text = fit([`📋 <b>${esc(LEAGUE_NAMES[leagueId] || `League ${leagueId}`)} · ${esc(date)}</b>\nStatistical picks (no web check yet). Tap a match for details.`, lines.join("\n"), "<i>Probabilities, never certainties. Not betting advice.</i>"]);
  } catch (e) {
    text = `⚠ ${esc(String(e.message).slice(0, 300))}`;
  }
  const markup = rows.length ? kb(rows) : undefined;
  if (mid) await edit(env, chat, mid, text, markup); else await send(env, chat, text, markup);
}

async function showTeamFixtures(env, chat, teamId) {
  const tz = tzOf(env);
  await working(env, chat, "Finding the next matches…", async () => {
    const fx = ((await football(`/fixtures?team=${teamId}&next=3`, env)).response || []).slice(0, 3);
    if (!fx.length) return { text: "No upcoming matches found for that team." };
    return { text: "📅 <b>Next matches</b>", markup: kb(fx.map((f) => [btn(`${fmtDateTime(f.fixture.date, tz)} · ${f.teams.home.name} v ${f.teams.away.name}`, `A:${f.fixture.id}`)])) };
  });
}

async function findTeam(env, chat, raw) {
  const q = cleanQuery(raw);
  if (q.length < 3) { await send(env, chat, "Type at least 3 letters of a team name, for example /match arsenal."); return; }
  const teams = (await football(`/teams?search=${encodeURIComponent(q)}`, env, 21600)).response || [];
  if (!teams.length) { await send(env, chat, `No team found for “${esc(q)}”.`); return; }
  if (teams.length === 1) { await showTeamFixtures(env, chat, teams[0].team.id); return; }
  await send(env, chat, "Which team?", kb(teams.slice(0, 6).map((t) => [btn(`${t.team.name}${t.team.country ? ` (${t.team.country})` : ""}`, `T:${t.team.id}`)])));
}

async function findLeague(env, chat, raw) {
  const q = cleanQuery(raw), date = todayIn(tzOf(env));
  if (q.length < 3) { await send(env, chat, "Type at least 3 letters, for example /league bundesliga."); return; }
  const found = (await football(`/leagues?search=${encodeURIComponent(q)}`, env, 21600)).response || [];
  if (!found.length) { await send(env, chat, `No competition found for “${esc(q)}”.`); return; }
  await send(env, chat, `Competitions matching “${esc(q)}” (fixtures for ${esc(date)}):`, kb(found.slice(0, 8).map((x) => [btn(`${x.league.name}${x.country?.name ? ` · ${x.country.name}` : ""}`, `L:${x.league.id}:${date}`)])));
}

/* ---- routing ---- */
function dateArg(arg, tz) {
  const a = arg.trim().toLowerCase();
  if (!a || a === "today") return todayIn(tz);
  if (a === "tomorrow") return todayIn(tz, 1);
  if (a === "yesterday") return todayIn(tz, -1);
  return validDate(a) ? a : null;
}

async function onMessage(env, msg) {
  const chat = msg.chat.id, text = (msg.text || "").trim(), tz = tzOf(env);
  if (!text) return;
  if (!text.startsWith("/")) return findTeam(env, chat, text);
  const [raw, ...rest] = text.split(/\s+/), cmd = raw.toLowerCase().replace(/@\w+$/, ""), arg = rest.join(" ");
  switch (cmd) {
    case "/start": case "/help": case "/app": return send(env, chat, HELP, appButton());
    case "/today": { const d = dateArg(arg, tz); return d ? showToday(env, chat, d) : send(env, chat, "Use /today, /today tomorrow or a date like 2026-12-20."); }
    case "/live": return showLive(env, chat);
    case "/match": return findTeam(env, chat, arg);
    case "/league": return findLeague(env, chat, arg);
    default: return send(env, chat, "I don't know that command. Send /help.");
  }
}

async function onCallback(env, cq) {
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  const chat = cq.message?.chat?.id;
  if (!chat) return;
  const [k, a, b] = String(cq.data || "").split(":"), tz = tzOf(env);
  switch (k) {
    case "D": return showToday(env, chat, validDate(a) ? a : todayIn(tz));
    case "L": return validId(a) && validDate(b) ? leagueDay(env, chat, a, b) : undefined;
    case "Z": return validId(a) && validDate(b) ? analyzeAll(env, chat, a, b) : undefined;
    case "A": return validId(a) ? showAnalysis(env, chat, a) : undefined;
    case "G": return validId(a) ? runAgentFor(env, chat, a) : undefined;
    case "S": return validId(a) ? showLogs(env, chat, a) : undefined;
    case "T": return validId(a) ? showTeamFixtures(env, chat, a) : undefined;
    case "V": return showLive(env, chat);
  }
}

const allowedIds = (env) => new Set(String(env.ALLOWED_USER_IDS || "").split(",").map((x) => x.trim()).filter(Boolean));
let APP_ORIGIN = "";
const appButton = () => (APP_ORIGIN ? kb([[{ text: "📱 Open the forecasts app", web_app: { url: APP_ORIGIN } }]]) : undefined);

const seenUpdates = new Set();
async function alreadySeen(env, id) {
  if (id == null) return false;
  if (env.CACHE) {
    if (await env.CACHE.get(`upd:${id}`)) return true;
    await env.CACHE.put(`upd:${id}`, "1", { expirationTtl: 3600 });
    return false;
  }
  if (seenUpdates.has(id)) return true;
  seenUpdates.add(id);
  if (seenUpdates.size > 500) seenUpdates.delete(seenUpdates.values().next().value);
  return false;
}

async function processUpdate(update, env) {
  const msg = update.message, cq = update.callback_query, from = (msg || cq)?.from;
  const chat = msg?.chat?.id ?? cq?.message?.chat?.id;
  if (!from || !chat || (await alreadySeen(env, update.update_id))) return;
  const allowed = allowedIds(env);
  if (!allowed.has(String(from.id))) {
    if (cq) await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
    await send(env, chat, allowed.size ? "This bot is private." : `Your Telegram user ID is <code>${esc(from.id)}</code>.\nAdd it to the ALLOWED_USER_IDS variable on the Worker, then send /start again.`);
    return;
  }
  try {
    if (msg) await onMessage(env, msg); else if (cq) await onCallback(env, cq);
  } catch (e) {
    await send(env, chat, `⚠ ${esc(String(e.message || "Something went wrong.").slice(0, 300))}`);
  }
}

/* ====================== Mini App: auth + API ====================== */
const enc = new TextEncoder();
async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
const toHex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");

// Telegram signs initData with the bot token; verify it so only real Telegram users reach the API.
async function verifyInitData(initData, env) {
  if (!initData || !env.TELEGRAM_BOT_TOKEN) return null;
  const params = new URLSearchParams(initData), hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), env.TELEGRAM_BOT_TOKEN);
  if (!safeEqual(toHex(await hmac(secret, check)), hash)) return null;
  const age = Date.now() / 1000 - Number(params.get("auth_date"));
  if (!(age > -300 && age < 86400)) return null; // signed within the last 24 hours
  try { return JSON.parse(params.get("user")); } catch { return null; }
}

async function requireUser(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const user = await verifyInitData(auth.startsWith("tma ") ? auth.slice(4) : "", env);
  if (!user?.id) throw httpError(401, "Open this app from inside Telegram.");
  const allowed = allowedIds(env);
  if (!allowed.has(String(user.id))) {
    throw httpError(403, allowed.size ? "This app is private." : "Not unlocked yet. Add your user ID to the ALLOWED_USER_IDS secret.", { userId: user.id });
  }
  return user;
}

const compactFixture = (f) => ({
  id: f.fixture.id, date: f.fixture.date, status: f.fixture.status?.short, elapsed: f.fixture.status?.elapsed ?? null,
  venue: f.fixture.venue?.name || null, league: { id: f.league?.id, name: f.league?.name },
  home: { id: f.teams.home.id, name: f.teams.home.name }, away: { id: f.teams.away.id, name: f.teams.away.name }, goals: f.goals || {}
});

async function handleApi(request, env, url, user) {
  const p = url.pathname, q = url.searchParams;
  if (p === "/api/me") {
    return json({ user: { id: user.id, name: user.first_name || "" }, timezone: tzOf(env), agent: Boolean(env.ANTHROPIC_API_KEY),
      leagues: leagueIds(env).map((id) => ({ id: Number(id), name: LEAGUE_NAMES[id] || `League ${id}` })) });
  }
  if (p === "/api/fixtures") {
    if (q.get("live") === "1") {
      const wanted = new Set(leagueIds(env));
      const fx = ((await football("/fixtures?live=all", env)).response || []).filter((f) => wanted.has(String(f.league?.id)));
      return json({ fixtures: fx.slice(0, 60).map(compactFixture) });
    }
    if (!validId(q.get("league")) || !validDate(q.get("date"))) throw httpError(400, "Choose a competition and a valid date.");
    return json({ fixtures: (await leagueFixtures(env, q.get("league"), q.get("date"))).slice(0, 60).map(compactFixture) });
  }
  if (p === "/api/search") {
    const term = cleanQuery(q.get("q"));
    if (term.length < 3) throw httpError(400, "Type at least 3 letters.");
    const [t, l] = await Promise.all([
      football(`/teams?search=${encodeURIComponent(term)}`, env, 21600).catch(() => null),
      football(`/leagues?search=${encodeURIComponent(term)}`, env, 21600).catch(() => null)
    ]);
    if (!t && !l) throw httpError(502, "Search is unavailable right now.");
    return json({
      teams: (t?.response || []).slice(0, 6).map((x) => ({ id: x.team.id, name: x.team.name, country: x.team.country || "" })),
      leagues: (l?.response || []).slice(0, 6).map((x) => ({ id: x.league.id, name: x.league.name, country: x.country?.name || "" }))
    });
  }
  const team = p.match(/^\/api\/team\/(\d{1,12})\/next$/);
  if (team) return json({ fixtures: ((await football(`/fixtures?team=${team[1]}&next=4`, env)).response || []).slice(0, 4).map(compactFixture) });
  const m = p.match(/^\/api\/analysis\/(\d{1,12})(\/agent)?$/);
  if (m) {
    const id = m[1], refresh = q.get("refresh") === "1";
    const cachedAgent = refresh ? null : await cacheGet(env, `agent:${id}`);
    if (!m[2]) return json(cachedAgent ? { ...cachedAgent, cached: true } : await getBase(id, env, refresh));
    if (!env.ANTHROPIC_API_KEY) throw httpError(503, "The web agent isn't connected yet. Add the ANTHROPIC_API_KEY secret.");
    if (cachedAgent) return json({ ...cachedAgent, cached: true });
    const base = await getBase(id, env, false);
    await agentBudget(env);
    const result = await runWebAgent(base, env);
    await cachePut(env, `agent:${id}`, result, 2700);
    return json(result);
  }
  throw httpError(404, "API route not found.");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    APP_ORIGIN = url.origin;
    if (url.pathname.startsWith("/api/")) {
      if (request.method !== "GET") return json({ error: "Only GET requests are supported." }, 405, { "Cache-Control": "no-store" });
      try {
        const user = await requireUser(request, env);
        const response = await handleApi(request, env, url, user);
        response.headers.set("Cache-Control", "no-store");
        return response;
      } catch (e) {
        return json({ error: e.message || "Request failed.", ...(e.extra || {}) }, e.status || 502, { "Cache-Control": "no-store" });
      }
    }
    if (url.pathname === "/setup") {
      if (!env.WEBHOOK_SECRET || !safeEqual(url.searchParams.get("secret") || "", env.WEBHOOK_SECRET)) return new Response("Forbidden", { status: 403 });
      if (!env.TELEGRAM_BOT_TOKEN) return Response.json({ ok: false, error: "Add the TELEGRAM_BOT_TOKEN secret first." });
      const webhook = await tg(env, "setWebhook", { url: `${url.origin}/telegram`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
      const commands = await tg(env, "setMyCommands", { commands: [
        { command: "app", description: "Open the forecasts mini app" }, { command: "today", description: "Pick a competition for today" },
        { command: "live", description: "Matches in play now" }, { command: "match", description: "Next matches of a team" },
        { command: "league", description: "Find a competition" }, { command: "help", description: "How to use the bot" }
      ] });
      const menu = await tg(env, "setChatMenuButton", { menu_button: { type: "web_app", text: "Forecasts", web_app: { url: url.origin } } });
      return Response.json({
        webhook, commands, menu, appUrl: url.origin,
        secretsPresent: { API_FOOTBALL_KEY: Boolean(env.API_FOOTBALL_KEY), ANTHROPIC_API_KEY: Boolean(env.ANTHROPIC_API_KEY), ALLOWED_USER_IDS: Boolean(env.ALLOWED_USER_IDS), CACHE_KV: Boolean(env.CACHE) }
      });
    }
    if (url.pathname === "/telegram" && request.method === "POST") {
      if (!env.WEBHOOK_SECRET || !safeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", env.WEBHOOK_SECRET)) return new Response("Forbidden", { status: 403 });
      const update = await request.json().catch(() => null);
      if (update) {
        const work = processUpdate(update, env).catch((e) => console.error("update failed:", String(e.message || e).slice(0, 200)));
        ctx.waitUntil(work);
        await Promise.race([work, sleep(50000)]); // answer Telegram before it retries; work may continue in the background
      }
      return new Response("ok");
    }
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Football bot is running.");
  }
};
