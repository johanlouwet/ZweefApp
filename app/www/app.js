"use strict";
/* Zweef Voortgang: leerlingenvoortgang uit de gliding.app API.
   Praat met de eigen server (/api, /auth, /admin); die bewaart de API-sleutel en bepaalt per rol wat je ziet.
   Rollen: leerling (enkel eigen pagina, enkel via de website), instructeur, beheerder. */

const N_DAYS = 5;
const EXCLUDE_CLUSTERS = new Set(["LVZC"]);           // administratie, geen oefeningen
const MAIN_CURRICULA = ["Basisopleiding SPL", "DTO"]; // bij gelijke stand wint de eerste
const LAUNCH_CURRICULA = { "Lierstart": ["lier"], "Sleepstart": ["sleep"], "Zelfstart": ["zelf"] };
const NEXT_CATS_MAIN = 2;
// Stappen bij tikken op een score (na de laatste stap terug naar de oorspronkelijke waarde)
const STEPS_RANK = ["briefing", "demo", 1, 2, 3, 4, 5];
const STEPS_BOOL = ["assigned"];
const RANK_ORDER = [null, "briefing", "demo", 0, 1, 2, 3, 4, 5];

// ---------- opslag ----------
const store = {
  get(k, def = null) { try { const v = localStorage.getItem(k); return v === null ? def : v; } catch (e) { return def; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { } },
};
// oude versies bewaarden de API-sleutel lokaal: opruimen
["apiKey", "club", "instructorId", "instructorName"].forEach(k => store.del(k));

let ME = null;   // { uid, role, name, app } van de ingelogde persoon
const isStaff = () => !!ME && (ME.role === "instructeur" || ME.role === "beheerder");
const isAdmin = () => !!ME && ME.role === "beheerder";
class NeedLogin extends Error { }

// ---------- helpers ----------
const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const DOW = ["zo", "ma", "di", "wo", "do", "vr", "za"];
const fmtShort = d => d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(2, 4)}` : "—";
const fmtDay = d => { const x = new Date(d + "T12:00:00"); return `${DOW[x.getDay()]} ${d.slice(8, 10)}/${d.slice(5, 7)}`; };
const initials = n => n.split(/\s+/).filter(Boolean).map(w => w[0]).filter(c => c === c.toUpperCase()).slice(0, 2).join("") || n[0];
const isDone = sc => !!sc && (sc.s === 5 || sc.s === "assigned");

function badge(s, title = "") {
  let cls, txt;
  if (typeof s === "number") { cls = "b" + s; txt = s; }
  else if (s === "assigned") { cls = "bok"; txt = "✓"; }
  else if (s === "revoked") { cls = "brev"; txt = "✗"; }
  else if (s === "demo") { cls = "bdemo"; txt = "demo"; }
  else if (s === "briefing") { cls = "bbrief"; txt = "brief"; }
  else { cls = "bdemo"; txt = s; }
  return `<span class="badge ${cls}" title="${esc(title)}">${esc(txt)}</span>`;
}

function setStatus(msg, err = false) {
  const el = $("#status");
  if (!msg) { el.hidden = true; return; }
  el.hidden = false; el.textContent = msg; el.className = "status" + (err ? " err" : "");
}

// ---------- API ----------
// Aanvraag naar onze eigen server; de sessie-cookie gaat automatisch mee.
async function server(url, body) {
  const opts = { credentials: "same-origin", headers: { "Accept": "application/json" } };
  if (body !== undefined) { opts.method = "POST"; opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  const r = await fetch(url, opts);
  if (r.status === 401) throw new NeedLogin("Niet ingelogd");
  let data = {};
  try { data = await r.json(); } catch (e) { }
  if (!r.ok) throw new Error(data.error || `Fout ${r.status}`);
  return data;
}
const api = (path, body) => server("/api/" + path, body);

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

async function loadAll(progress) {
  const year = new Date().getFullYear();
  progress("Catalogus, opleidingen en vluchten ophalen…");
  const [catalog, trainings, fl1, fl0, videos] = await Promise.all([
    api("competencies.json"), api("trainings.json"),
    api(`flights.json?year=${year}`), api(`flights.json?year=${year - 1}`).catch(() => []),
    api("videos.json").catch(() => ({})),
  ]);

  // catalogus
  const clusters = [], compCluster = {};
  for (const cl of [...catalog].sort((a, b) => a.order - b.order)) {
    if (EXCLUDE_CLUSTERS.has(cl.name)) continue;
    const cats = [...cl.categories].sort((a, b) => a.order - b.order).map((cat, i) => {
      const comps = [...cat.competencies].sort((a, b) => a.order - b.order)
        .map(c => ({ id: c.id, name: (c.label || c.unique_key).trim(), scoring: c.scoring }));
      comps.forEach(c => compCluster[c.id] = cl.id);
      return { id: cat.id, name: (cat.label || cat.name || `Blok ${i + 1}`).trim(), comps };
    });
    clusters.push({ id: cl.id, name: cl.name, cats });
  }

  // leerlingen
  const students = new Map();
  for (const t of trainings) {
    if (!students.has(t.user_id)) students.set(t.user_id, { id: t.user_id, name: t.user_name, trainings: [] });
    students.get(t.user_id).trainings.push({ cluster: t.cluster_id, status: t.status, started: t.started_date });
  }
  if (!isStaff() && !students.has(ME.uid)) students.set(ME.uid, { id: ME.uid, name: ME.name, trainings: [], member: true });

  // vluchten
  const flights = {}, methods = {}, pilotNames = {};
  for (const f of [...fl1, ...fl0]) {
    if (f.is_deleted) continue;
    if (f.gezagvoerder_id && f.gezagvoerder_naam) pilotNames[f.gezagvoerder_id] ??= f.gezagvoerder_naam.trim();
    if (f.tweede_inzittende_id && f.tweede_inzittende_naam) pilotNames[f.tweede_inzittende_id] ??= f.tweede_inzittende_naam.trim();
    for (const uid of new Set([f.gezagvoerder_id, f.tweede_inzittende_id])) {
      if (!uid) continue;
      const d = ((flights[uid] ??= {})[f.datum] ??= { n: 0, min: 0 });
      d.n++; d.min += f.vluchtduur || 0;
      (methods[uid] ??= new Set()).add(f.start_methode);
    }
  }

  // scores per leerling
  const ids = [...students.keys()];
  let done = 0;
  const results = await pool(ids, 6, async uid => {
    const r = await api(`competencies/user.json?user_id=${uid}`);
    progress(`Scores ophalen… ${++done}/${ids.length}`);
    return r;
  });

  ids.forEach((uid, k) => {
    const s = students.get(uid);
    s.scores = results[k].filter(r => r.competency_id in compCluster).map(r => ({
      c: r.competency_id, s: r.score, d: r.date_assigned, i: r.instructor_name || "", r: r.remark || "",
    }));
    s.flights = flights[uid] || {};
    const dates = s.scores.map(x => x.d).filter(Boolean).sort();
    s.lastChange = dates[dates.length - 1] || null;
    s.methods = [...(methods[uid] || [])];
    s.proposal = propose(s, clusters, new Set(s.methods));
  });

  // instructeurs = iedereen die ooit een opleidingsscore gaf (LVZC/ledenadministratie telt niet; langste naamvariant per id)
  const instr = {};
  results.flat().forEach(r => {
    if (r.instructor_id && r.competency_id in compCluster && (r.instructor_name || "").length > (instr[r.instructor_id] || "").length) instr[r.instructor_id] = r.instructor_name;
  });
  const instructors = Object.entries(instr).map(([id, name]) => ({ id: +id, name })).sort((a, b) => a.name.localeCompare(b.name));

  // leden: iedereen die de laatste twee jaar vloog en geen opleiding volgt (pagina wordt pas bij openen geladen)
  const members = !isStaff() ? [] : Object.entries(pilotNames)
    .filter(([uid]) => !students.has(+uid))
    .map(([uid, name]) => ({ id: +uid, name, flights: flights[uid] || {}, methods: [...(methods[uid] || [])] }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return { fetched: new Date().toISOString(), owner: ME.uid, clusters, instructors, videos, members,
           students: [...students.values()].sort((a, b) => a.name.localeCompare(b.name)) };
}

// een lid openen: scores ophalen en als leerling (member: true) toevoegen, zodat alle schermen werken
async function loadMember(id) {
  const m = (DATA.members || []).find(x => x.id === id);
  if (!m) return null;
  const raw = await api(`competencies/user.json?user_id=${id}`);
  const s = { id, name: m.name, trainings: [], member: true, flights: m.flights, methods: m.methods };
  s.scores = raw.filter(r => r.competency_id in compInfo).map(r => ({
    c: r.competency_id, s: r.score, d: r.date_assigned, i: r.instructor_name || "", r: r.remark || "",
  }));
  const dates = s.scores.map(x => x.d).filter(Boolean).sort();
  s.lastChange = dates[dates.length - 1] || null;
  s.proposal = propose(s, DATA.clusters, new Set(s.methods));
  DATA.students.push(s);
  return s;
}

// ---------- voorstel volgende les ----------
function propose(s, clusters, flown) {
  const scores = Object.fromEntries(s.scores.map(x => [x.c, x]));
  const byId = Object.fromEntries(clusters.map(c => [c.id, c]));
  const enrolled = Object.fromEntries(s.trainings.map(t => [t.cluster, t]));

  const repeat = [];
  for (const cl of clusters) for (const cat of cl.cats) for (const c of cat.comps) {
    const sc = scores[c.id];
    if (sc && !isDone(sc)) repeat.push({ cluster: cl.name, cat: cat.name, id: c.id, name: c.name, s: sc.s, d: sc.d });
  }

  const nDone = cid => byId[cid].cats.reduce((a, cat) => a + cat.comps.filter(c => isDone(scores[c.id])).length, 0);
  const active = clusters.map(c => c.id).filter(cid => enrolled[cid] && enrolled[cid].status !== "completed");
  const mains = active.filter(cid => MAIN_CURRICULA.includes(byId[cid].name))
    .sort((a, b) => nDone(b) - nDone(a) || MAIN_CURRICULA.indexOf(byId[a].name) - MAIN_CURRICULA.indexOf(byId[b].name));
  const plan = mains.length ? [[mains[0], NEXT_CATS_MAIN]] : [];
  for (const cid of active) {
    const meth = LAUNCH_CURRICULA[byId[cid].name];
    if (meth && (meth.some(m => flown.has(m)) || nDone(cid))) plan.push([cid, 1]);
  }

  const explain = [], gaps = [];
  for (const [cid, nCats] of plan) {
    const cats = byId[cid].cats.filter(cat => cat.comps.length);
    let frontier = 0;
    cats.forEach((cat, i) => { if (cat.comps.some(c => isDone(scores[c.id]))) frontier = i; });
    for (const cat of cats.slice(0, frontier)) {
      const n = cat.comps.filter(c => !scores[c.id]).length;
      if (n) gaps.push({ cluster: byId[cid].name, cat: cat.name, n });
    }
    let taken = 0;
    for (const cat of cats.slice(frontier)) {
      const items = cat.comps.filter(c => !scores[c.id]).map(c => ({ id: c.id, name: c.name }));
      if (!items.length) continue;
      explain.push({ cluster: byId[cid].name, cat: cat.name, catId: cat.id, items, total: cat.comps.length });
      if (++taken === nCats) break;
    }
  }
  return { explain, repeat, gaps };
}

// ---------- staat ----------
let DATA = null;
let compInfo = {}, clusterById = {};
const ui = { q: "", sort: store.get("sort", "recent"), mode: store.get("mode", "scored") };

function setData(d) {
  DATA = d;
  clusterById = Object.fromEntries(d.clusters.map(c => [c.id, c]));
  compInfo = {};
  d.clusters.forEach(cl => cl.cats.forEach(cat => cat.comps.forEach(c => compInfo[c.id] = { ...c, cluster: cl.id })));
}

// ---------- bewerken ----------
// pending: "uid:cid" -> { uid, cid, from, to }. Lokaal bewaard tot "Bewaar" (ook na herstart van de app).
let pending = {};
try { pending = JSON.parse(store.get("pending", "{}")) || {}; } catch (e) { pending = {}; }
const savePending = () => { store.set("pending", JSON.stringify(pending)); updateSaveBtn(); };
const pendingFor = (uid, cid) => pending[`${uid}:${cid}`];

function nextScore(scoring, orig, cur) {
  const base = orig === "revoked" ? null : orig;
  const steps = scoring === "boolean" ? STEPS_BOOL
    : STEPS_RANK.filter(v => RANK_ORDER.indexOf(v) > RANK_ORDER.indexOf(base));
  const cycle = [orig, ...steps.filter(v => v !== orig)];
  const i = cycle.findIndex(v => v === cur);
  return cycle[(i + 1) % cycle.length];
}

function bump(uid, cid) {
  const s = DATA.students.find(x => x.id === uid);
  const orig = s.scores.find(x => x.c === cid)?.s ?? null;
  const k = `${uid}:${cid}`;
  const cur = pending[k] ? pending[k].to : orig;
  const to = nextScore(compInfo[cid].scoring, orig, cur);
  if (to === orig) delete pending[k];
  else pending[k] = { uid, cid, from: orig, to };
  savePending();
}

function updateSaveBtn() {
  const n = Object.keys(pending).length, b = $("#save");
  b.hidden = n === 0;
  b.textContent = `Bewaar (${n})`;
}

async function saveAll() {
  const items = Object.values(pending);
  if (!items.length) return;
  if (!isStaff()) return;
  const names = [...new Set(items.map(p => DATA.students.find(s => s.id === p.uid)?.name))].join(", ");
  if (!confirm(`${items.length} score${items.length > 1 ? "s" : ""} opslaan in gliding.app?\n\n${names}\n\nInstructeur: ${ME.name}`)) return;
  const btn = $("#save"); btn.disabled = true;
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  let ok = 0; const errors = [];
  for (const p of items) {
    setStatus(`Opslaan… ${ok + errors.length + 1}/${items.length}`);
    try {
      // de server zet de ingelogde instructeur als instructor_id
      await api("competencies/assign.json", { user_id: p.uid, id: p.cid, score: p.to, date_assigned: today });
      // lokaal bijwerken zodat het scherm meteen klopt
      const s = DATA.students.find(x => x.id === p.uid);
      s.scores = s.scores.filter(x => x.c !== p.cid);
      s.scores.push({ c: p.cid, s: p.to, d: today, i: ME.name, r: "" });
      s.lastChange = today;
      s.proposal = propose(s, DATA.clusters, new Set(s.methods || []));
      delete pending[`${p.uid}:${p.cid}`];
      ok++;
    } catch (e) {
      if (e instanceof NeedLogin) { savePending(); btn.disabled = false; return showLogin(); }
      errors.push(`${compInfo[p.cid]?.name || p.cid}: ${e.message}`);
    }
  }
  savePending();
  store.set("cache", JSON.stringify(DATA));
  btn.disabled = false;
  if (errors.length) setStatus(`${ok} opgeslagen, ${errors.length} mislukt. ${errors[0]}`, true);
  else setStatus(`${ok} score${ok > 1 ? "s" : ""} opgeslagen.`);
  route(true);
}

async function refresh() {
  if (!ME) return showLogin();
  const btn = $("#refresh"); btn.disabled = true;
  if (!DATA) $("#view").innerHTML = `<div class="spin"></div><p class="none" id="prog">Laden…</p>`;
  try {
    const d = await loadAll(msg => { setStatus(msg); const p = $("#prog"); if (p) p.textContent = msg; });
    setData(d);
    store.set("cache", JSON.stringify(d));
    setStatus("");
    route();
  } catch (e) {
    if (e instanceof NeedLogin) { ME = null; return showLogin(); }
    setStatus(e.message || String(e), true);
    if (!DATA) $("#view").innerHTML = `<div class="none">Kon geen gegevens laden.<br><br><button class="btn sec" onclick="location.reload()">Opnieuw proberen</button></div>`;
  } finally { btn.disabled = false; }
}

// ---------- schermen ----------
function viewList() {
  if (!isStaff()) {   // een leerling ziet enkel de eigen pagina
    const own = DATA.students.find(s => s.id === ME.uid);
    if (own) { history.replaceState(null, "", "#/leerling/" + own.id); $("#back").hidden = true; return viewStudent(own.id); }
    $("#title").textContent = "Mijn voortgang";
    $("#view").innerHTML = `<div class="card none">Er is nog geen opleiding voor jou geregistreerd in gliding.app.</div>`;
    return;
  }
  $("#title").textContent = "Voortgang leerlingen";
  const q = ui.q.toLowerCase();
  const arr = DATA.students.filter(s => !s.member && s.name.toLowerCase().includes(q));
  const mem = q.length < 2 ? [] : (DATA.members || []).filter(m => m.name.toLowerCase().includes(q));
  arr.sort(ui.sort === "name" ? (a, b) => a.name.localeCompare(b.name)
    : (a, b) => (b.lastChange || "").localeCompare(a.lastChange || "") || a.name.localeCompare(b.name));
  const items = arr.map(s => {
    const nxt = s.proposal.explain[0];
    return `<div class="stu" data-id="${s.id}">
      <div class="av">${esc(initials(s.name))}</div>
      <div class="grow"><div class="n">${esc(s.name)}${Object.values(pending).some(p => p.uid === s.id) ? `<span class="pdot" title="niet bewaarde wijzigingen"></span>` : ""}</div>
        <div class="next">${nxt ? "Volgende: " + esc(nxt.cat) : "Geen open oefeningen"}</div></div>
      <div class="m">${fmtShort(s.lastChange)}<br>${s.scores.length} scores</div></div>`;
  }).join("");
  $("#view").innerHTML = `
    <input class="search" id="q" placeholder="Zoek leerling of lid…" value="${esc(ui.q)}" autocomplete="off">
    <div class="sortrow">Sorteer:
      <button class="pill ${ui.sort === "recent" ? "on" : ""}" data-sort="recent">recentste wijziging</button>
      <button class="pill ${ui.sort === "name" ? "on" : ""}" data-sort="name">naam</button></div>
    <div class="list">${items || (mem.length ? "" : `<div class="none">Geen resultaten</div>`)}</div>
    ${mem.length ? `<h4 class="lh">Leden</h4><div class="list">${mem.slice(0, 30).map(m => {
      const days = Object.keys(m.flights).sort();
      return `<div class="stu" data-id="${m.id}"><div class="av lid">${esc(initials(m.name))}</div>
        <div class="grow"><div class="n">${esc(m.name)}</div><div class="next">lid · geen opleiding ingeschreven</div></div>
        <div class="m">${fmtShort(days[days.length - 1])}<br>${days.length} vliegdagen</div></div>`;
    }).join("")}</div>${mem.length > 30 ? `<p class="muted small">+${mem.length - 30} meer, typ verder…</p>` : ""}` : ""}
    <p class="muted small">${DATA.students.filter(s => !s.member).length} leerlingen · zoek ook op naam van een lid · bijgewerkt ${new Date(DATA.fetched).toLocaleString("nl-BE", { dateStyle: "short", timeStyle: "short" })}</p>`;
  const qi = $("#q");
  qi.oninput = e => { ui.q = e.target.value; const pos = qi.selectionStart; viewList(); const n = $("#q"); n.focus(); n.setSelectionRange(pos, pos); };
  document.querySelectorAll("[data-sort]").forEach(b => b.onclick = () => { ui.sort = b.dataset.sort; store.set("sort", ui.sort); viewList(); });
  document.querySelectorAll(".stu").forEach(el => el.onclick = () => location.hash = "#/leerling/" + el.dataset.id);
}

// voorbeeldweergave: een instructeur bekijkt een leerlingpagina zoals de leerling ze ziet
let preview = false;
const staffView = () => isStaff() && !preview;

// links naar uitlegvideo's per oefening (= categorie); tabel komt van de server: /api/videos.json
function videoLinks(catId) {
  const v = (DATA && DATA.videos && DATA.videos[catId]) || [];
  return v.map(x => ` <a class="vid" href="https://youtu.be/${encodeURIComponent(x.id)}" target="_blank" rel="noopener" title="${esc(x.t)}">▶ ${esc((x.t.match(/^\d+/) || ["video"])[0])}</a>`).join("");
}

function proposalHTML(s) {
  const p = s.proposal, MAXR = 8, MAXG = 4;
  const explain = p.explain.length ? p.explain.map(e => `
    <div class="pcat"><div class="pt">${esc(e.cat)}${videoLinks(e.catId)}</div>
      <div class="pm">${esc(e.cluster)}${e.items.length < e.total ? ` · ${e.items.length}/${e.total} open` : ""}</div>
      <ul>${e.items.map(i => `<li>${esc(i.name ?? i)}</li>`).join("")}</ul></div>`).join("")
    : `<div class="pm">Geen open oefeningen in de lopende modules.</div>`;
  const repeat = p.repeat.length ? `<ul class="rep">${p.repeat.slice(0, MAXR).map(r =>
    `<li>${badge(r.s)} ${esc(r.name)} <span class="pm">· ${esc(r.cat)}</span></li>`).join("")}${p.repeat.length > MAXR ? `<li class="pm">+${p.repeat.length - MAXR} meer</li>` : ""}</ul>`
    : `<div class="pm">Niets lopend.</div>`;
  const gaps = p.gaps.length ? `<div class="gaps"><b>Nog niet afgetekend, eerder in het curriculum:</b> ${p.gaps.slice(0, MAXG).map(g => `${esc(g.cat)} (${g.n})`).join(", ")}${p.gaps.length > MAXG ? `, +${p.gaps.length - MAXG} meer` : ""}</div>` : "";
  return `<div class="card proposal"><h3>${staffView() ? "Voorstel volgende les" : "Jouw volgende lessen"}</h3>
    <h4>${staffView() ? "Uitleggen: volgende oefeningen" : "Volgende oefeningen"}</h4>${explain}
    <h4>Herhalen / verder oefenen</h4>${repeat}${gaps}</div>`;
}

function viewStudent(id) {
  const s = DATA.students.find(x => x.id === id);
  if (!s && isStaff() && (DATA.members || []).some(m => m.id === id)) {
    $("#view").innerHTML = `<div class="spin"></div>`;
    loadMember(id).then(() => { if (location.hash.startsWith("#/leerling/" + id)) viewStudent(id); })
      .catch(e => { $("#view").innerHTML = `<div class="card none">${esc(e.message)}</div>`; });
    return;
  }
  if (!s || (!isStaff() && id !== ME.uid)) { location.hash = "#/"; return; }
  $("#title").textContent = staffView() ? s.name : "Mijn voortgang";
  const edit = staffView();
  const scoreBy = Object.fromEntries(s.scores.map(x => [x.c, x]));
  const days = [...new Set(s.scores.map(x => x.d).filter(Boolean))].sort().slice(-N_DAYS);
  const daySet = new Set(days);
  const enrolled = s.trainings.map(t => t.cluster);
  const clusterIds = [...new Set([...enrolled, ...s.scores.map(x => compInfo[x.c].cluster)])]
    .filter(cid => clusterById[cid])
    .sort((a, b) => DATA.clusters.findIndex(c => c.id === a) - DATA.clusters.findIndex(c => c.id === b));

  const nums = s.scores.filter(x => typeof x.s === "number");
  const n5 = nums.filter(x => x.s === 5).length;
  const changed = s.scores.filter(x => daySet.has(x.d)).length;
  const fDays = Object.keys(s.flights).sort();

  let rows = "", shown = 0;
  for (const cid of clusterIds) {
    const cl = clusterById[cid];
    let block = "", tot = 0, done = 0;
    for (const cat of cl.cats) {
      let catRows = "";
      for (const c of cat.comps) {
        const sc = scoreBy[c.id];
        const pd = edit ? pendingFor(s.id, c.id) : null;
        tot++; if (isDone(sc)) done++;
        const recent = sc && daySet.has(sc.d);
        if (!pd && ui.mode === "changed" && !recent) continue;
        if (!pd && ui.mode === "scored" && !sc) continue;
        const tip = sc ? `${sc.d}${sc.i ? " · " + sc.i : ""}${sc.r ? " · " + sc.r : ""}` : "";
        const cells = days.map(d => `<td>${sc && sc.d === d ? badge(sc.s, tip) : `<span class="empty">·</span>`}</td>`).join("");
        let cur;
        if (pd) cur = badge(pd.to) + `<span class="olddate">was ${pd.from === null ? "—" : esc(labelOf(pd.from))}</span>`;
        else cur = sc ? badge(sc.s, tip) + (daySet.has(sc.d) ? "" : `<span class="olddate">${fmtShort(sc.d)}</span>`) : `<span class="empty">${edit ? "+" : "—"}</span>`;
        catRows += `<tr class="${recent ? "chg" : ""}${pd ? " pend" : ""}"><td class="ex">${esc(c.name)}</td>${cells}<td class="cur${edit ? " edit" : ""}" data-c="${c.id}">${cur}</td></tr>`;
        shown++;
      }
      if (catRows) {
        if (cl.cats.length > 1) block += `<tr class="cat"><td class="ex">${esc(cat.name)}${videoLinks(cat.id)}</td><td colspan="${days.length + 1}"></td></tr>`;
        block += catRows;
      }
    }
    if (block) rows += `<tr class="grp"><td class="ex">${esc(cl.name)}${cl.cats.length === 1 ? videoLinks(cl.cats[0].id) : ""}<div class="pm">${done}/${tot} afgerond</div></td><td colspan="${days.length + 1}"></td></tr>` + block;
  }
  const head = days.map(d => { const f = s.flights[d]; return `<th>${fmtDay(d)}<span class="dsub">${f ? `${f.n}× · ${f.min}′` : "geen vl."}</span></th>`; }).join("");

  const pv = !isStaff() ? "" : preview
    ? `<div class="card previewbar">Zo ziet <b>${esc(s.name)}</b> deze pagina. <a href="#/leerling/${s.id}">Terug naar instructeursweergave</a></div>`
    : `<p class="small"><a href="#/leerling/${s.id}/als-leerling">Bekijk als leerling</a></p>`;
  $("#view").innerHTML = `${pv}
    <div class="chips">${s.trainings.map(t => `<span class="chip ${t.status === "completed" ? "done" : ""}">${esc(clusterById[t.cluster]?.name || t.cluster)}</span>`).join("")}</div>
    ${proposalHTML(s)}
    <div class="kpis">
      <div class="kpi"><b>${fmtShort(s.lastChange)}</b><span>laatste scorewijziging</span></div>
      <div class="kpi"><b>${changed}</b><span>wijzigingen, laatste ${days.length || N_DAYS} scoredagen</span></div>
      <div class="kpi"><b>${n5} / ${nums.length - n5}</b><span>oefeningen op 5 / onder 5</span></div>
      <div class="kpi"><b>${fmtShort(fDays[fDays.length - 1])}</b><span>laatste vlucht · ${fDays.length} vliegdagen</span></div>
    </div>
    <div class="seg" id="mode">
      <button data-m="changed" class="${ui.mode === "changed" ? "on" : ""}">Gewijzigd</button>
      <button data-m="scored" class="${ui.mode === "scored" ? "on" : ""}">Met score</button>
      <button data-m="all" class="${ui.mode === "all" ? "on" : ""}">Alle</button>
    </div>
    ${shown ? `<div class="tablewrap"><table>
      <thead><tr><th class="ex">Oefening</th>${head}<th class="cur">Nu</th></tr></thead>
      <tbody>${rows}</tbody></table></div>` : `<div class="card none">Geen oefeningen voor deze filter.</div>`}
    <div class="legend">${badge(5)} ${badge(4)} ${badge(3)} ${badge(0)} ${badge("demo")} ${badge("briefing")} ${badge("assigned")} afgetekend ${badge("revoked")} ingetrokken</div>
    ${edit ? `<p class="muted small">Tik op een score in de kolom <b>Nu</b> om ze één stap te verhogen (${STEPS_RANK.map(labelOf).join(" → ")}; afvinkbare oefeningen: ✓). Na de laatste stap keert ze terug naar de oorspronkelijke waarde. Wijzigingen gaan pas naar gliding.app met <b>Bewaar</b> bovenaan, op naam van ${esc(ME.name)}. Gebruik de filter <b>Alle</b> om een oefening zonder score te starten.</p>` : ""}
    <p class="muted small">Kolommen = de laatste ${N_DAYS} dagen waarop een score wijzigde. De API geeft enkel de meest recente score per oefening.</p>`;
  document.querySelectorAll("#mode button").forEach(b => b.onclick = () => { ui.mode = b.dataset.m; store.set("mode", ui.mode); viewStudent(id, true); });
  const tbl = $("#view table");
  if (tbl && edit) tbl.addEventListener("click", e => {
    const td = e.target.closest("td.edit");
    if (!td) return;
    const x = $("#view .tablewrap").scrollLeft;
    bump(id, +td.dataset.c);
    viewStudent(id, true);
    const w = $("#view .tablewrap"); if (w) w.scrollLeft = x;
  });
}

const labelOf = v => v === "assigned" ? "✓" : v === "revoked" ? "✗" : v === "briefing" ? "brief" : String(v);

// ---------- inloggen ----------
function showLogin(msg) {
  ME = null;
  $("#title").textContent = "Inloggen";
  $("#back").hidden = true;
  ["#refresh", "#settingsBtn", "#save"].forEach(s => $(s).hidden = true);
  const inApp = navigator.userAgent.includes("ZweefVoortgangApp");
  const email = store.get("loginEmail", "");
  $("#view").innerHTML = `
    <div class="card">
      <h3>Inloggen bij Zweef Voortgang</h3>
      <p class="muted small">Vul je e-mailadres in. Je krijgt een mail met een inloglink${inApp ? " en een code" : ""} (30 minuten geldig). Daarna blijf je 30 dagen ingelogd.</p>
      ${msg ? `<p class="small" style="color:var(--s0)">${esc(msg)}</p>` : ""}
      <label for="email">E-mailadres</label>
      <input class="f" id="email" type="email" inputmode="email" autocomplete="email" value="${esc(email)}">
      <button class="btn" id="sendLink">Stuur inlogmail</button>
      <div id="codeBox" hidden>
        <p class="small" id="sentMsg"></p>
        <label for="code">Code uit de mail</label>
        <input class="f" id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 cijfers">
        <button class="btn" id="sendCode">Inloggen met code</button>
      </div>
      ${inApp ? `<p class="muted small">Leerlingen: log in via de website, niet via de app.</p>` : `<p class="muted small">Geen mail gekregen? Kijk ook in je spammap.</p>`}
    </div>`;
  $("#sendLink").onclick = async () => {
    const e = $("#email").value.trim();
    if (!e) return;
    store.set("loginEmail", e);
    $("#sendLink").disabled = true;
    try {
      await server("/auth/request", { email: e });
      $("#codeBox").hidden = false;
      $("#sentMsg").textContent = `Als ${e} gekend is, is er nu een mail onderweg. ${inApp ? "Vul de code in" : "Klik op de link in de mail, of vul de code in"}.`;
      if (!inApp) $("#sentMsg").textContent = `Als ${e} gekend is, is er nu een mail onderweg. Klik op de link in de mail.`;
      if (!inApp) $("#codeBox").querySelectorAll("label,input,button").forEach(x => x.hidden = true);
    } catch (err) { setStatus(err.message, true); }
    finally { setTimeout(() => { const b = $("#sendLink"); if (b) b.disabled = false; }, 60000); }
  };
  $("#sendCode").onclick = async () => {
    try {
      await server("/auth/code", { email: $("#email").value.trim(), code: $("#code").value.trim() });
      location.hash = "#/"; location.reload();
    } catch (err) { setStatus(err.message, true); }
  };
}

async function logout() {
  if (Object.keys(pending).length && !confirm("Er zijn nog niet bewaarde scores. Toch afmelden? Ze gaan verloren.")) return;
  try { await server("/auth/logout", {}); } catch (e) { }
  ["cache", "pending"].forEach(k => store.del(k));
  pending = {}; DATA = null;
  location.hash = "#/"; location.reload();
}

// ---------- account ----------
const ROLE_LABEL = { leerling: "Leerling", instructeur: "Instructeur", beheerder: "Beheerder" };

function viewAccount() {
  $("#title").textContent = "Account";
  $("#view").innerHTML = `
    <div class="card">
      <h3>${esc(ME.name)}</h3>
      <p class="muted">${ROLE_LABEL[ME.role] || ME.role}</p>
      ${isStaff() ? `<p class="muted small">Scores die je bewaart, worden in gliding.app op jouw naam gezet.</p>` : ""}
      ${isAdmin() ? `<button class="btn sec" id="toAdmin">Beheer: toegang en e-mailadressen</button>` : ""}
      <button class="btn sec" id="logout">Afmelden</button>
    </div>
    <p class="muted small" style="text-align:center">Zweef Voortgang · versie ${esc(window.APP_VERSION || "dev")}</p>`;
  $("#logout").onclick = logout;
  const a = $("#toAdmin"); if (a) a.onclick = () => location.hash = "#/beheer";
}

// ---------- beheer ----------
function parseCsv(text) {
  // verwacht kolommen user_id;naam_gliding;rol;...;email (koppeling.csv) of user_id;naam;rol;email
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(l => l.trim());
  const sep = (lines[0] || "").includes(";") ? ";" : ",";
  const head = lines[0].toLowerCase().split(sep).map(h => h.trim());
  const col = names => head.findIndex(h => names.includes(h));
  const iu = col(["user_id", "uid", "id"]), iname = col(["naam_gliding", "naam", "name"]), irole = col(["rol", "role"]), imail = col(["email", "e-mail", "mail"]);
  if (iu < 0 || imail < 0) throw new Error("CSV moet de kolommen user_id en email hebben");
  return lines.slice(1).map(l => l.split(sep).map(x => x.trim()))
    .map(c => ({ uid: +c[iu], name: iname >= 0 ? c[iname] : "", role: irole >= 0 ? c[irole].toLowerCase() : "leerling", email: c[imail] }))
    .filter(r => r.uid && r.email && ["leerling", "instructeur", "beheerder"].includes(r.role));
}

async function viewAdmin() {
  if (!isAdmin()) { location.hash = "#/"; return; }
  $("#title").textContent = "Beheer";
  $("#view").innerHTML = `<div class="spin"></div>`;
  let people;
  try { people = await server("/admin/people"); }
  catch (e) { $("#view").innerHTML = `<div class="card none">${esc(e.message)}</div>`; return; }

  // iedereen uit gliding.app (leerlingen + instructeurs) samen met de gekoppelde adressen
  const byUid = {};
  people.forEach(p => { (byUid[p.uid] ??= []).push(p); });
  const known = new Map();
  (DATA?.students || []).filter(s => !s.member).forEach(s => known.set(s.id, { uid: s.id, name: s.name, role: "leerling" }));
  (DATA?.instructors || []).forEach(i => known.set(i.id, { uid: i.id, name: i.name.replace(/\s+BE\.\S+$/, ""), role: "instructeur" }));
  people.forEach(p => { if (!known.has(p.uid)) known.set(p.uid, { uid: p.uid, name: p.name, role: p.role }); });
  const rows = [...known.values()].sort((a, b) => (a.role === b.role ? 0 : a.role === "leerling" ? 1 : -1) || a.name.localeCompare(b.name));
  const missing = rows.filter(r => !byUid[r.uid]).length;

  const rowHTML = r => {
    const p = (byUid[r.uid] || [])[0];
    const role = p?.role || r.role;
    return `<div class="arow" data-uid="${r.uid}" data-name="${esc(r.name)}" data-old="${esc(p?.email || "")}">
      <label class="an">${p ? `<input type="checkbox" class="inv" data-role="${esc(role)}" data-invited="${p.invited ? 1 : ""}">` : ""}<span><b>${esc(r.name)}</b><span class="pm">#${r.uid}${p?.invited ? ` · uitgenodigd ${fmtShort(p.invited)}` : ""}</span></span></label>
      <input class="f" type="email" placeholder="e-mailadres" value="${esc(p?.email || "")}">
      <select class="f">${["leerling", "lid", "instructeur", "beheerder"].map(x => `<option ${x === role ? "selected" : ""}>${x}</option>`).join("")}</select>
      <div class="abtn"><button class="pill" data-act="save">Bewaar</button>
      ${p ? `<button class="pill" data-act="del">Verwijder</button><button class="pill" data-act="revoke" title="Meldt deze persoon af op alle toestellen">Afmelden</button>` : ""}</div>
    </div>`;
  };

  $("#view").innerHTML = `
    <div class="card">
      <h3>Toegang</h3>
      <p class="muted small">Wie een e-mailadres heeft, kan inloggen met een mail-link. Leerlingen zien enkel hun eigen voortgang en loggen enkel in via de website. ${missing} ${missing === 1 ? "persoon heeft" : "personen hebben"} nog geen adres.</p>
      <input class="search" id="aq" placeholder="Zoek…">
      <div class="invbar">
        <span class="muted small">Selecteer:</span>
        <button class="pill" data-sel="leerling">leerlingen</button>
        <button class="pill" data-sel="new">nog niet uitgenodigd</button>
        <button class="pill" data-sel="none">geen</button>
        <button class="savebtn" id="invite" disabled>Uitnodigen</button>
      </div>
      <p class="muted small">Een uitnodiging is een mail met uitleg en een inlogknop die 7 dagen geldig is.</p>
      <div id="alist">${rows.map(rowHTML).join("")}</div>
    </div>
    <div class="card">
      <h3>Persoon toevoegen</h3>
      <p class="muted small">Voor wie niet in de lijst hierboven staat, bv. een <b>lid</b> dat geen leerling meer is. Een lid ziet enkel de eigen opleidingsgegevens en logt enkel in via de website. Zoek op naam: de lijst bevat iedereen die de laatste twee jaar vloog.</p>
      <div class="addform">
        <label>Naam<input class="f" id="addName" list="pilots" placeholder="typ een naam…" autocomplete="off"></label>
        <datalist id="pilots"></datalist>
        <label>E-mailadres<input class="f" id="addEmail" type="email" placeholder="naam@voorbeeld.be"></label>
        <label>Rol<select class="f" id="addRole">${["lid", "leerling", "instructeur", "beheerder"].map(x => `<option>${x}</option>`).join("")}</select></label>
        <div class="muted small" id="addInfo">&nbsp;</div>
        <button class="savebtn" id="addBtn">Toevoegen</button>
      </div>
    </div>
    <div class="card">
      <h3>Importeren</h3>
      <p class="muted small">Plak een CSV met de kolommen <code>user_id</code>, <code>rol</code> en <code>email</code> (bv. koppeling.csv, gescheiden door ;). Rijen met rol "lid" of zonder koppeling worden overgeslagen.</p>
      <textarea class="f" id="csv" rows="5"></textarea>
      <button class="btn sec" id="imp">Importeren</button>
    </div>`;

  // persoon toevoegen: namen + gliding.app-id's uit de vluchten van dit en vorig jaar
  const pilots = new Map();   // naam -> uid
  const yr = new Date().getFullYear();
  Promise.all([api(`flights.json?year=${yr}`), api(`flights.json?year=${yr - 1}`)].map(p => p.catch(() => [])))
    .then(lists => {
      for (const f of lists.flat()) for (const [i, n] of [["gezagvoerder_id", "gezagvoerder_naam"], ["tweede_inzittende_id", "tweede_inzittende_naam"]])
        if (f[i] && f[n] && !pilots.has(f[n].trim())) pilots.set(f[n].trim(), f[i]);
      const dl = $("#pilots");
      if (dl) dl.innerHTML = [...pilots.keys()].sort((a, b) => a.localeCompare(b)).map(n => `<option value="${esc(n)}">`).join("");
    });
  const pick = () => {
    const name = $("#addName").value.trim(), uid = pilots.get(name);
    const has = uid && byUid[uid];
    $("#addInfo").textContent = !name ? " " : !uid ? "Niet gevonden: kies een naam uit de lijst."
      : has ? `#${uid} · heeft al toegang als ${has[0].role}; toevoegen vervangt dat niet maar geeft een extra adres.` : `#${uid}`;
    return uid;
  };
  $("#addName").oninput = pick;
  $("#addBtn").onclick = async () => {
    const uid = pick(), name = $("#addName").value.trim(), email = $("#addEmail").value.trim(), role = $("#addRole").value;
    if (!uid) return setStatus("Kies een naam uit de lijst.", true);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return setStatus("Vul een geldig e-mailadres in.", true);
    try {
      await server("/admin/person", { uid, name, role, email });
      setStatus(`${name} toegevoegd als ${role}. Gebruik Uitnodigen om de inlogmail te sturen.`);
      viewAdmin();
    } catch (err) { setStatus(err.message, true); }
  };

  $("#aq").oninput = e => {
    const q = e.target.value.toLowerCase();
    document.querySelectorAll(".arow").forEach(r => r.hidden = !(r.dataset.name.toLowerCase().includes(q) || r.querySelector("input[type=email]").value.toLowerCase().includes(q)));
  };
  $("#alist").addEventListener("click", async e => {
    const b = e.target.closest("button[data-act]"); if (!b) return;
    const row = b.closest(".arow"), uid = +row.dataset.uid, name = row.dataset.name;
    const email = row.querySelector("input[type=email]").value.trim(), role = row.querySelector("select").value;
    try {
      if (b.dataset.act === "save") await server("/admin/person", { uid, name, role, email, oldEmail: row.dataset.old });
      if (b.dataset.act === "del" && confirm(`Toegang van ${name} verwijderen?`)) { await server("/admin/delete", { email: row.dataset.old }); await server("/admin/revoke", { uid }); }
      if (b.dataset.act === "revoke" && confirm(`${name} afmelden op alle toestellen?`)) await server("/admin/revoke", { uid });
      setStatus("Bewaard."); viewAdmin();
    } catch (err) { setStatus(err.message, true); }
  });
  // uitnodigen: aanvinken (zichtbare rijen) en versturen
  const boxes = () => [...document.querySelectorAll("#alist .inv")];
  const upd = () => {
    const n = boxes().filter(x => x.checked).length;
    $("#invite").disabled = !n;
    $("#invite").textContent = n ? `Uitnodigen (${n})` : "Uitnodigen";
  };
  $("#alist").addEventListener("change", e => { if (e.target.classList.contains("inv")) upd(); });
  document.querySelectorAll(".invbar [data-sel]").forEach(b => b.onclick = () => {
    const m = b.dataset.sel;
    boxes().forEach(x => {
      const visible = !x.closest(".arow").hidden;
      x.checked = m === "none" ? false
        : visible && (m === "leerling" ? x.dataset.role === "leerling" : !x.dataset.invited);
    });
    upd();
  });
  $("#invite").onclick = async () => {
    const sel = boxes().filter(x => x.checked).map(x => x.closest(".arow"));
    if (!sel.length) return;
    const names = sel.map(r => r.dataset.name);
    if (!confirm(`Uitnodiging mailen naar ${sel.length} ${sel.length === 1 ? "persoon" : "personen"}?\n\n${names.slice(0, 15).join(", ")}${names.length > 15 ? ` en ${names.length - 15} anderen` : ""}`)) return;
    $("#invite").disabled = true; $("#invite").textContent = "Versturen…";
    try {
      const r = await server("/admin/invite", { emails: sel.map(row => row.dataset.old) });
      setStatus(`${r.sent} uitnodiging${r.sent === 1 ? "" : "en"} verstuurd${r.errors.length ? `, ${r.errors.length} mislukt: ${r.errors[0]}` : ""}.`, !!r.errors.length);
      viewAdmin();
    } catch (err) { setStatus(err.message, true); upd(); }
  };

  $("#imp").onclick = async () => {
    try {
      const rows = parseCsv($("#csv").value);
      const r = await server("/admin/import", { rows });
      setStatus(`${r.imported} geïmporteerd${r.errors.length ? `, ${r.errors.length} fouten: ${r.errors[0]}` : ""}.`, !!r.errors.length);
      viewAdmin();
    } catch (err) { setStatus(err.message, true); }
  };
}

// ---------- navigatie ----------
function route(keepScroll) {
  if (!ME) return showLogin();
  const h = location.hash || "#/";
  $("#back").hidden = h === "#/" || (!isStaff() && h.startsWith("#/leerling/"));
  if (keepScroll !== true) window.scrollTo(0, 0);
  if (h === "#/account") return viewAccount();
  if (h === "#/beheer") return viewAdmin();
  if (!DATA) return;
  const m = h.match(/^#\/leerling\/(\d+)(\/als-leerling)?/);
  preview = !!(m && m[2]);
  if (m) return viewStudent(+m[1]);
  viewList();
}

// ---------- start ----------
$("#back").onclick = () => history.length > 1 ? history.back() : (location.hash = "#/");
// home: instructeur naar de leerlingenlijst, leerling/lid naar de eigen pagina (viewList stuurt door)
$("#home").onclick = () => { ui.q = ""; if ((location.hash || "#/") === "#/") route(); else location.hash = "#/"; };
$("#refresh").onclick = refresh;
$("#save").onclick = saveAll;
$("#settingsBtn").onclick = () => location.hash = "#/account";
window.addEventListener("hashchange", () => route());

(async () => {
  try { ME = await server("/auth/me"); }
  catch (e) {
    if (e instanceof NeedLogin) return showLogin();
    $("#view").innerHTML = `<div class="card none">Server niet bereikbaar.<br><br><button class="btn sec" onclick="location.reload()">Opnieuw proberen</button></div>`;
    return;
  }
  if (ME.app && !isStaff()) return showLogin("Leerlingen loggen in via de website.");
  // lokale gegevens van een andere gebruiker nooit tonen
  try {
    const c = JSON.parse(store.get("cache") || "null");
    if (c && c.owner === ME.uid) setData(c); else { store.del("cache"); store.del("pending"); pending = {}; }
  } catch (e) { }
  if (!isStaff()) { pending = {}; store.del("pending"); }
  updateSaveBtn();
  route();
  refresh();
})();
