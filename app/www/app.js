"use strict";
/* Zweef Voortgang: leerlingenvoortgang uit de gliding.app API.
   Haalt alles live op met de API-sleutel uit de instellingen en bewaart de laatste stand lokaal. */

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
const settings = () => ({
  key: store.get("apiKey", ""), club: store.get("club", "bzc"),
  instrId: +store.get("instructorId", "0") || null, instr: store.get("instructorName", ""),
});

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
async function api(path, body) {
  const { key, club } = settings();
  const opts = { headers: { "X-API-KEY": key, "Accept": "application/json" } };
  if (body) { opts.method = "POST"; opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  const r = await fetch(`https://admin.gliding.app/club/${encodeURIComponent(club)}/api/${path}`, opts);
  if (r.status === 401 || r.status === 403) throw new Error("API-sleutel geweigerd (controleer de instellingen)");
  if (!r.ok) {
    let detail = "";
    try { const j = await r.json(); detail = j.detail || j.message || JSON.stringify(j); } catch (e) { }
    throw new Error(`API-fout ${r.status} bij ${path.split("?")[0]}${detail ? ": " + detail : ""}`);
  }
  return r.json().catch(() => ({}));
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

async function loadAll(progress) {
  const year = new Date().getFullYear();
  progress("Catalogus, opleidingen en vluchten ophalen…");
  const [catalog, trainings, fl1, fl0] = await Promise.all([
    api("competencies.json"), api("trainings.json"),
    api(`flights.json?year=${year}`), api(`flights.json?year=${year - 1}`).catch(() => []),
  ]);

  // catalogus
  const clusters = [], compCluster = {};
  for (const cl of [...catalog].sort((a, b) => a.order - b.order)) {
    if (EXCLUDE_CLUSTERS.has(cl.name)) continue;
    const cats = [...cl.categories].sort((a, b) => a.order - b.order).map((cat, i) => {
      const comps = [...cat.competencies].sort((a, b) => a.order - b.order)
        .map(c => ({ id: c.id, name: (c.label || c.unique_key).trim(), scoring: c.scoring }));
      comps.forEach(c => compCluster[c.id] = cl.id);
      return { name: (cat.label || cat.name || `Blok ${i + 1}`).trim(), comps };
    });
    clusters.push({ id: cl.id, name: cl.name, cats });
  }

  // leerlingen
  const students = new Map();
  for (const t of trainings) {
    if (!students.has(t.user_id)) students.set(t.user_id, { id: t.user_id, name: t.user_name, trainings: [] });
    students.get(t.user_id).trainings.push({ cluster: t.cluster_id, status: t.status, started: t.started_date });
  }

  // vluchten
  const flights = {}, methods = {};
  for (const f of [...fl1, ...fl0]) {
    if (f.is_deleted) continue;
    for (const uid of new Set([f.gezagvoerder_id, f.tweede_inzittende_id])) {
      if (!students.has(uid)) continue;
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

  // instructeurs = iedereen die ooit een score gaf (langste naamvariant per id)
  const instr = {};
  results.flat().forEach(r => {
    if (r.instructor_id && (r.instructor_name || "").length > (instr[r.instructor_id] || "").length) instr[r.instructor_id] = r.instructor_name;
  });
  const instructors = Object.entries(instr).map(([id, name]) => ({ id: +id, name })).sort((a, b) => a.name.localeCompare(b.name));

  return { fetched: new Date().toISOString(), club: settings().club.toUpperCase(), clusters, instructors,
           students: [...students.values()].sort((a, b) => a.name.localeCompare(b.name)) };
}

// ---------- voorstel volgende les ----------
function propose(s, clusters, flown) {
  const scores = Object.fromEntries(s.scores.map(x => [x.c, x]));
  const byId = Object.fromEntries(clusters.map(c => [c.id, c]));
  const enrolled = Object.fromEntries(s.trainings.map(t => [t.cluster, t]));

  const repeat = [];
  for (const cl of clusters) for (const cat of cl.cats) for (const c of cat.comps) {
    const sc = scores[c.id];
    if (sc && !isDone(sc)) repeat.push({ cluster: cl.name, cat: cat.name, name: c.name, s: sc.s, d: sc.d });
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
      const items = cat.comps.filter(c => !scores[c.id]).map(c => c.name);
      if (!items.length) continue;
      explain.push({ cluster: byId[cid].name, cat: cat.name, items, total: cat.comps.length });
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
  const names = [...new Set(items.map(p => DATA.students.find(s => s.id === p.uid)?.name))].join(", ");
  const { instr, instrId } = settings();
  const who = instrId ? `Instructeur: ${instr}` : "ZONDER instructeur: de scores moeten dan nog gevalideerd worden in gliding.app.\n(Kies een instructeur bij ⚙ Instellingen.)";
  if (!confirm(`${items.length} score${items.length > 1 ? "s" : ""} opslaan in gliding.app?\n\n${names}\n\n${who}`)) return;
  const btn = $("#save"); btn.disabled = true;
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  let ok = 0; const errors = [];
  for (const p of items) {
    setStatus(`Opslaan… ${ok + errors.length + 1}/${items.length}`);
    try {
      // instructor_id staat niet in de API-documentatie maar wordt wel aanvaard (getest 05/12/2026)
      const body = { user_id: p.uid, id: p.cid, score: p.to, date_assigned: today };
      if (instrId) body.instructor_id = instrId;
      await api("competencies/assign.json", body);
      // lokaal bijwerken zodat het scherm meteen klopt
      const s = DATA.students.find(x => x.id === p.uid);
      s.scores = s.scores.filter(x => x.c !== p.cid);
      s.scores.push({ c: p.cid, s: p.to, d: today, i: instrId ? instr : "", r: "" });
      s.lastChange = today;
      s.proposal = propose(s, DATA.clusters, new Set(s.methods || []));
      delete pending[`${p.uid}:${p.cid}`];
      ok++;
    } catch (e) {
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
  if (!settings().key) { location.hash = "#/instellingen"; return; }
  const btn = $("#refresh"); btn.disabled = true;
  if (!DATA) $("#view").innerHTML = `<div class="spin"></div><p class="none" id="prog">Laden…</p>`;
  try {
    const d = await loadAll(msg => { setStatus(msg); const p = $("#prog"); if (p) p.textContent = msg; });
    setData(d);
    store.set("cache", JSON.stringify(d));
    setStatus("");
    route();
  } catch (e) {
    setStatus(e.message || String(e), true);
    if (!DATA) $("#view").innerHTML = `<div class="none">Kon geen gegevens laden.<br><br><button class="btn sec" onclick="location.hash='#/instellingen'">Instellingen</button></div>`;
  } finally { btn.disabled = false; }
}

// ---------- schermen ----------
function viewList() {
  $("#title").textContent = "Voortgang leerlingen";
  const q = ui.q.toLowerCase();
  const arr = DATA.students.filter(s => s.name.toLowerCase().includes(q));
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
    <input class="search" id="q" placeholder="Zoek leerling…" value="${esc(ui.q)}" autocomplete="off">
    <div class="sortrow">Sorteer:
      <button class="pill ${ui.sort === "recent" ? "on" : ""}" data-sort="recent">recentste wijziging</button>
      <button class="pill ${ui.sort === "name" ? "on" : ""}" data-sort="name">naam</button></div>
    <div class="list">${items || `<div class="none">Geen resultaten</div>`}</div>
    <p class="muted small">${DATA.students.length} leerlingen · ${esc(DATA.club)} · bijgewerkt ${new Date(DATA.fetched).toLocaleString("nl-BE", { dateStyle: "short", timeStyle: "short" })}</p>`;
  const qi = $("#q");
  qi.oninput = e => { ui.q = e.target.value; const pos = qi.selectionStart; viewList(); const n = $("#q"); n.focus(); n.setSelectionRange(pos, pos); };
  document.querySelectorAll("[data-sort]").forEach(b => b.onclick = () => { ui.sort = b.dataset.sort; store.set("sort", ui.sort); viewList(); });
  document.querySelectorAll(".stu").forEach(el => el.onclick = () => location.hash = "#/leerling/" + el.dataset.id);
}

function proposalHTML(s) {
  const p = s.proposal, MAXR = 8, MAXG = 4;
  const explain = p.explain.length ? p.explain.map(e => `
    <div class="pcat"><div class="pt">${esc(e.cat)}</div>
      <div class="pm">${esc(e.cluster)}${e.items.length < e.total ? ` · ${e.items.length}/${e.total} open` : ""}</div>
      <ul>${e.items.map(i => `<li>${esc(i)}</li>`).join("")}</ul></div>`).join("")
    : `<div class="pm">Geen open oefeningen in de lopende modules.</div>`;
  const repeat = p.repeat.length ? `<ul class="rep">${p.repeat.slice(0, MAXR).map(r =>
    `<li>${badge(r.s)} ${esc(r.name)} <span class="pm">· ${esc(r.cat)}</span></li>`).join("")}${p.repeat.length > MAXR ? `<li class="pm">+${p.repeat.length - MAXR} meer</li>` : ""}</ul>`
    : `<div class="pm">Niets lopend.</div>`;
  const gaps = p.gaps.length ? `<div class="gaps"><b>Nog niet afgetekend, eerder in het curriculum:</b> ${p.gaps.slice(0, MAXG).map(g => `${esc(g.cat)} (${g.n})`).join(", ")}${p.gaps.length > MAXG ? `, +${p.gaps.length - MAXG} meer` : ""}</div>` : "";
  return `<div class="card proposal"><h3>Voorstel volgende les</h3>
    <h4>Uitleggen: volgende oefeningen</h4>${explain}
    <h4>Herhalen / verder oefenen</h4>${repeat}${gaps}</div>`;
}

function viewStudent(id) {
  const s = DATA.students.find(x => x.id === id);
  if (!s) { location.hash = "#/"; return; }
  $("#title").textContent = s.name;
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
        const pd = pendingFor(s.id, c.id);
        tot++; if (isDone(sc)) done++;
        const recent = sc && daySet.has(sc.d);
        if (!pd && ui.mode === "changed" && !recent) continue;
        if (!pd && ui.mode === "scored" && !sc) continue;
        const tip = sc ? `${sc.d}${sc.i ? " · " + sc.i : ""}${sc.r ? " · " + sc.r : ""}` : "";
        const cells = days.map(d => `<td>${sc && sc.d === d ? badge(sc.s, tip) : `<span class="empty">·</span>`}</td>`).join("");
        let cur;
        if (pd) cur = badge(pd.to) + `<span class="olddate">was ${pd.from === null ? "—" : esc(labelOf(pd.from))}</span>`;
        else cur = sc ? badge(sc.s, tip) + (daySet.has(sc.d) ? "" : `<span class="olddate">${fmtShort(sc.d)}</span>`) : `<span class="empty">+</span>`;
        catRows += `<tr class="${recent ? "chg" : ""}${pd ? " pend" : ""}"><td class="ex">${esc(c.name)}</td>${cells}<td class="cur edit" data-c="${c.id}">${cur}</td></tr>`;
        shown++;
      }
      if (catRows) {
        if (cl.cats.length > 1) block += `<tr class="cat"><td class="ex">${esc(cat.name)}</td><td colspan="${days.length + 1}"></td></tr>`;
        block += catRows;
      }
    }
    if (block) rows += `<tr class="grp"><td class="ex">${esc(cl.name)}<div class="pm">${done}/${tot} afgerond</div></td><td colspan="${days.length + 1}"></td></tr>` + block;
  }
  const head = days.map(d => { const f = s.flights[d]; return `<th>${fmtDay(d)}<span class="dsub">${f ? `${f.n}× · ${f.min}′` : "geen vl."}</span></th>`; }).join("");

  $("#view").innerHTML = `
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
    <p class="muted small">Tik op een score in de kolom <b>Nu</b> om ze één stap te verhogen (${STEPS_RANK.map(labelOf).join(" → ")}; afvinkbare oefeningen: ✓). Na de laatste stap keert ze terug naar de oorspronkelijke waarde. Wijzigingen gaan pas naar gliding.app met <b>Bewaar</b> bovenaan. Gebruik de filter <b>Alle</b> om een oefening zonder score te starten.</p>
    <p class="muted small">Kolommen = de laatste ${N_DAYS} dagen waarop een score wijzigde. De API geeft enkel de meest recente score per oefening.</p>`;
  document.querySelectorAll("#mode button").forEach(b => b.onclick = () => { ui.mode = b.dataset.m; store.set("mode", ui.mode); viewStudent(id, true); });
  const tbl = $("#view table");
  if (tbl) tbl.addEventListener("click", e => {
    const td = e.target.closest("td.edit");
    if (!td) return;
    const x = $("#view .tablewrap").scrollLeft;
    bump(id, +td.dataset.c);
    viewStudent(id, true);
    const w = $("#view .tablewrap"); if (w) w.scrollLeft = x;
  });
}

const labelOf = v => v === "assigned" ? "✓" : v === "revoked" ? "✗" : v === "briefing" ? "brief" : String(v);

function viewSettings() {
  $("#title").textContent = "Instellingen";
  const { key, club } = settings();
  $("#view").innerHTML = `
    <div class="card">
      <label for="club">Club-code</label>
      <input class="f" id="club" value="${esc(club)}" autocapitalize="off" autocomplete="off">
      <label for="key">API-sleutel (X-API-KEY)</label>
      <input class="f" id="key" value="${esc(key)}" type="password" autocapitalize="off" autocomplete="off" spellcheck="false">
      <p class="muted small">De sleutel blijft enkel op dit toestel. Je vindt hem in gliding.app bij de API-instellingen van de club.</p>
      <label for="instr">Instructeur</label>
      ${DATA && DATA.instructors && DATA.instructors.length
        ? `<select class="f" id="instr"><option value="">(geen: scores moeten dan nog gevalideerd worden)</option>${DATA.instructors.map(i =>
            `<option value="${i.id}" ${i.id === settings().instrId ? "selected" : ""}>${esc(i.name)}</option>`).join("")}</select>`
        : `<p class="muted small">Laad eerst de gegevens (sleutel invullen en opslaan); daarna kun je hier een instructeur kiezen.</p>`}
      <p class="muted small">Scores die je via de app bewaart, worden op naam van deze instructeur gezet.</p>
      <button class="btn" id="saveSettings">Opslaan en laden</button>
      ${DATA ? `<button class="btn sec" id="clear">Lokale gegevens wissen</button>` : ""}
    </div>
    <p class="muted small" style="text-align:center">Zweef Voortgang · versie ${esc(window.APP_VERSION || "dev")}</p>`;
  $("#saveSettings").onclick = () => {
    store.set("club", $("#club").value.trim() || "bzc");
    store.set("apiKey", $("#key").value.trim());
    const sel = $("#instr");
    if (sel && sel.tagName === "SELECT") {
      store.set("instructorId", sel.value || "0");
      store.set("instructorName", sel.value ? sel.options[sel.selectedIndex].text : "");
    }
    location.hash = "#/";
    refresh();
  };
  const c = $("#clear");
  if (c) c.onclick = () => { store.del("cache"); DATA = null; $("#view").innerHTML = `<div class="none">Gegevens gewist.</div>`; };
}

function route(keepScroll) {
  const h = location.hash || "#/";
  $("#back").hidden = h === "#/";
  if (keepScroll !== true) window.scrollTo(0, 0);
  if (h === "#/instellingen") return viewSettings();
  if (!DATA) { if (!settings().key) location.hash = "#/instellingen"; return; }
  const m = h.match(/^#\/leerling\/(\d+)/);
  if (m) return viewStudent(+m[1]);
  viewList();
}

// ---------- start ----------
$("#back").onclick = () => history.length > 1 ? history.back() : (location.hash = "#/");
$("#refresh").onclick = refresh;
$("#save").onclick = saveAll;
updateSaveBtn();
$("#settingsBtn").onclick = () => location.hash = "#/instellingen";
window.addEventListener("hashchange", route);

try { const c = store.get("cache"); if (c) setData(JSON.parse(c)); } catch (e) { }
route();
if (settings().key) refresh();
