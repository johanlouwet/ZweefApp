// Zweef Voortgang: server (Cloudflare Worker)
// - bewaart de gliding.app API-sleutel als geheim (nooit naar de browser)
// - inloggen met een eenmalige mail-link of 6-cijferige code, daarna een sessie-cookie van 30 dagen
// - rollen: leerling (enkel eigen gegevens, enkel via de website), instructeur, beheerder
// - geeft de app enkel de gegevens die bij de rol horen

const SESSION_TTL = 30 * 24 * 3600;   // 30 dagen
const LOGIN_TTL = 30 * 60;            // link/code 30 minuten geldig
const INVITE_TTL = 7 * 24 * 3600;     // link in een uitnodiging (beheerder): 7 dagen geldig
const CODE_TRIES = 5;                 // daarna is de code ongeldig
const RESEND_WAIT = 60;               // minstens 60 s tussen twee mails naar hetzelfde adres
const APP_UA = "ZweefVoortgangApp";   // staat in de user-agent van de Android-app
const ROLES = ["leerling", "lid", "instructeur", "beheerder"];
const webOnly = r => r === "leerling" || r === "lid";   // enkel eigen gegevens, enkel via de website
const COOKIE = "zv_session";

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/auth/")) return await auth(req, env, url);
      if (url.pathname.startsWith("/api/")) return await api(req, env, url, ctx);
      if (url.pathname.startsWith("/admin/")) return await admin(req, env, url);
      return env.ASSETS.fetch(req);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "Serverfout" }, 500);
    }
  },
};

// ---------- hulpfuncties ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
const isApp = req => (req.headers.get("user-agent") || "").includes(APP_UA);
const normEmail = e => String(e || "").trim().replace(/^["'<\s]+|["'>\s]+$/g, "").toLowerCase();
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const randomCode = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
const sha = async s => b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function getCookie(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
}
const sessionCookie = (val, maxAge) => `${COOKIE}=${val}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function readJson(req) {
  try { return await req.json(); } catch (e) { throw new HttpError(400, "Ongeldige aanvraag"); }
}

function sameOrigin(req, url) {
  // bescherming tegen CSRF: POST's moeten van onze eigen pagina komen
  const o = req.headers.get("origin");
  if (o && o !== url.origin) throw new HttpError(403, "Niet toegestaan");
}

const adminUids = env => String(env.ADMIN_UIDS || "").split(/[,\s]+/).filter(Boolean).map(Number);

// ---------- sessies ----------
async function getSession(req, env) {
  const id = getCookie(req, COOKIE);
  if (!id) return null;
  const s = await env.KV.get("sess:" + await sha(id), "json");
  if (!s) return null;
  const ver = +(await env.KV.get("ver:" + s.uid) || 0);   // "toegang intrekken" verhoogt deze teller
  return ver === s.ver ? s : null;
}

async function createSession(env, person) {
  const id = randomToken();
  const role = adminUids(env).includes(person.uid) ? "beheerder" : person.role;
  const ver = +(await env.KV.get("ver:" + person.uid) || 0);
  await env.KV.put("sess:" + await sha(id), JSON.stringify({ uid: person.uid, role, name: person.name, ver }), { expirationTtl: SESSION_TTL });
  return sessionCookie(id, SESSION_TTL);
}

async function requireSession(req, env) {
  const s = await getSession(req, env);
  if (!s) throw new HttpError(401, "Niet ingelogd");
  if (isApp(req) && webOnly(s.role)) throw new HttpError(403, "Leerlingen loggen in via de website.");
  return s;
}
const isStaff = s => s.role === "instructeur" || s.role === "beheerder";

// ---------- inloggen ----------
async function auth(req, env, url) {
  const p = url.pathname;

  if (p === "/auth/me" && req.method === "GET") {
    const s = await getSession(req, env);
    if (!s) return json({ error: "Niet ingelogd" }, 401);
    return json({ uid: s.uid, role: s.role, name: s.name, app: isApp(req) });
  }

  if (p === "/auth/request" && req.method === "POST") {
    sameOrigin(req, url);
    const email = normEmail((await readJson(req)).email);
    const generic = json({ ok: true });   // altijd hetzelfde antwoord: verraadt niet welke adressen bekend zijn
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return generic;
    let person = await env.KV.get("person:" + email, "json");
    // eerste aanmelding: het beheerdersadres (geheim ADMIN_EMAIL) werkt ook zonder koppeling in de opslag
    if (!person && env.ADMIN_EMAIL && normEmail(env.ADMIN_EMAIL) === email && adminUids(env)[0]) {
      person = { uid: adminUids(env)[0], role: "beheerder", name: "Beheerder" };
    }
    if (!person && env.ADMIN_EMAIL) {
      // diagnose zonder adressen te tonen
      const a = normEmail(env.ADMIN_EMAIL), [al, ad] = a.split("@"), [el, ed] = email.split("@");
      console.log(`beheerder-check: ADMIN_UIDS ${adminUids(env)[0] ? "ok" : "ONGELDIG (" + JSON.stringify(String(env.ADMIN_UIDS).length) + " tekens)"}` +
        ` | domein ${ad === ed ? "gelijk" : "VERSCHILLEND"} | naamdeel ${al === el ? "gelijk" : `VERSCHILLEND (lengte ${al?.length} vs ${el?.length})`}`);
    }
    console.log(`inlogaanvraag: ${person ? `gekend (uid ${person.uid}, ${person.role})` : "onbekend adres"}${env.ADMIN_EMAIL ? "" : " | ADMIN_EMAIL niet ingesteld"}`);
    if (!person) return generic;
    if (isApp(req) && webOnly(person.role) && !adminUids(env).includes(person.uid)) return generic;
    if (await env.KV.get("rl:" + email)) { console.log("inlogaanvraag: te snel na vorige mail, overgeslagen"); return generic; }
    await env.KV.put("rl:" + email, "1", { expirationTtl: RESEND_WAIT });

    const token = randomToken(), code = randomCode(), tokenHash = await sha(token);
    await env.KV.put("login:" + tokenHash, JSON.stringify({ ...person, email }), { expirationTtl: LOGIN_TTL });
    await env.KV.put("logincode:" + email, JSON.stringify({ codeHash: await sha(code + email), tokenHash, tries: 0, exp: Date.now() + LOGIN_TTL * 1000 }), { expirationTtl: LOGIN_TTL });
    await sendLoginMail(env, email, person.name, `${url.origin}/auth/verify?t=${token}`, code, person.role);
    return generic;
  }

  // Stap 1 van de link: een pagina met een knop. Zo verbruiken virusscanners die links "voorproeven" de link niet.
  if (p === "/auth/verify" && req.method === "GET") {
    const t = url.searchParams.get("t") || "";
    return new Response(page("Inloggen", `
      <p>Klik op de knop om in te loggen bij Zweef Voortgang.</p>
      <form method="post" action="/auth/verify"><input type="hidden" name="t" value="${esc(t)}">
      <button type="submit">Inloggen</button></form>`), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "same-origin" } });
  }

  if (p === "/auth/verify" && req.method === "POST") {
    sameOrigin(req, url);
    const t = String((await req.formData()).get("t") || "");
    const key = "login:" + await sha(t);
    const person = t && await env.KV.get(key, "json");
    if (!person) return new Response(page("Link ongeldig", `<p>Deze link is al gebruikt of verlopen. Vraag een nieuwe aan.</p><p><a href="/">Naar Zweef Voortgang</a></p>`), { status: 400, headers: { "content-type": "text/html; charset=utf-8" } });
    await env.KV.delete(key);
    await env.KV.delete("logincode:" + person.email);
    const cookie = await createSession(env, person);
    return new Response(null, { status: 303, headers: { location: "/", "set-cookie": cookie, "cache-control": "no-store" } });
  }

  if (p === "/auth/code" && req.method === "POST") {
    sameOrigin(req, url);
    const body = await readJson(req);
    const email = normEmail(body.email), code = String(body.code || "").replace(/\D/g, "");
    const rec = await env.KV.get("logincode:" + email, "json");
    const bad = () => new HttpError(400, "Code ongeldig of verlopen");
    if (!rec || rec.exp < Date.now()) throw bad();
    if (rec.codeHash !== await sha(code + email)) {
      rec.tries++;
      if (rec.tries >= CODE_TRIES) {
        await env.KV.delete("logincode:" + email);
        await env.KV.delete("login:" + rec.tokenHash);
      } else {
        await env.KV.put("logincode:" + email, JSON.stringify(rec), { expirationTtl: Math.max(60, Math.ceil((rec.exp - Date.now()) / 1000)) });
      }
      throw bad();
    }
    const person = await env.KV.get("login:" + rec.tokenHash, "json");
    await env.KV.delete("logincode:" + email);
    await env.KV.delete("login:" + rec.tokenHash);
    if (!person) throw bad();
    if (isApp(req) && webOnly(person.role) && !adminUids(env).includes(person.uid)) throw new HttpError(403, "Leerlingen loggen in via de website.");
    return json({ ok: true }, 200, { "set-cookie": await createSession(env, person) });
  }

  if (p === "/auth/logout" && req.method === "POST") {
    sameOrigin(req, url);
    const id = getCookie(req, COOKIE);
    if (id) await env.KV.delete("sess:" + await sha(id));
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  throw new HttpError(404, "Niet gevonden");
}

function page(title, body) {
  return `<!doctype html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;background:#f6f7f9;color:#1b1f24;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}
main{background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:24px;max-width:380px;width:100%}
h1{font-size:20px;margin:0 0 8px}button{width:100%;padding:12px;border:0;border-radius:10px;background:#2563eb;color:#fff;font:inherit;font-weight:600;cursor:pointer}
@media (prefers-color-scheme:dark){body{background:#101318;color:#e6e9ee}main{background:#171b22;border-color:#2a313b}}
</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

async function sendLoginMail(env, email, name, link, code, role, invite = null) {
  const btn = `<p><a href="${link}" style="display:inline-block;padding:12px 20px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600">Inloggen</a></p>`;
  let subject, html, text;
  if (invite) {
    const what = role === "leerling"
      ? "Je kan er zelf volgen waar je staat in je opleiding: welke oefeningen al afgetekend zijn, wat de volgende lessen zijn en uitlegvideo's bij de oefeningen."
      : role === "lid" ? "Je kan er je eigen opleidingsgegevens en afgetekende oefeningen bekijken."
      :"Je kan er de voortgang van de leerlingen volgen en scores geven.";
    subject = "Uitnodiging: Zweef Voortgang";
    html = `<p>Hallo ${esc(name)},</p>
<p>${esc(invite.from)} nodigt je uit voor <b>Zweef Voortgang</b> van de club. ${esc(what)}</p>
<p>Klik op de knop om meteen in te loggen. De knop werkt één keer en is 7 dagen geldig; daarna blijf je 30 dagen ingelogd.</p>
${btn}
<p>Later opnieuw inloggen: ga naar <a href="${invite.site}">${invite.site}</a>, vul dit e-mailadres in en je krijgt een nieuwe inlogmail.${webOnly(role) ? "" : " In de Android-app krijg je zo ook een code."}</p>
<p style="color:#666;font-size:13px">Tip: zet de website op het startscherm van je gsm (browsermenu → Toevoegen aan startscherm).</p>`;
    text = `Hallo ${name},\n\n${invite.from} nodigt je uit voor Zweef Voortgang. ${what}\n\nMeteen inloggen (één keer bruikbaar, 7 dagen geldig):\n${link}\n\nLater opnieuw inloggen: ${invite.site} , vul dit e-mailadres in.`;
  } else {
    const viaApp = !webOnly(role) ? `<p>In de Android-app: vul deze code in: <b style="font-size:20px;letter-spacing:2px">${code}</b></p>` : "";
    subject = "Inloggen bij Zweef Voortgang";
    html = `<p>Hallo ${esc(name)},</p>
<p>Klik op de knop om in te loggen bij <b>Zweef Voortgang</b>. De link werkt één keer en is 30 minuten geldig.</p>
${btn}
${viaApp}
<p style="color:#666;font-size:13px">Heb je dit niet aangevraagd? Dan mag je deze mail negeren.</p>`;
    text = `Hallo ${name},\n\nInloggen bij Zweef Voortgang (één keer bruikbaar, 30 minuten geldig):\n${link}\n${!webOnly(role) ? `\nCode voor de Android-app: ${code}\n` : ""}\nHeb je dit niet aangevraagd? Negeer deze mail dan.`;
  }

  if (!env.BREVO_API_KEY) {
    if (env.DEV_LOG_LINKS === "1") console.log(`[DEV] ${invite ? "uitnodiging" : "login"} voor ${email}: ${link} code ${code}`);
    return env.DEV_LOG_LINKS === "1";
  }
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { email: env.SENDER_EMAIL, name: "Zweef Voortgang" },
      to: [{ email, name }],
      subject,
      htmlContent: html, textContent: text,
    }),
  });
  const answer = (await r.text()).replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<adres>");
  if (!r.ok) console.error("Brevo-fout", r.status, answer);
  else console.log("Brevo nam de mail aan", r.status, answer);
  return r.ok;
}

// ---------- gegevens (proxy naar gliding.app, gefilterd per rol) ----------
async function upstream(env, path, search = "", init = {}, ctx, cacheSeconds = 0) {
  const target = `https://admin.gliding.app/club/${encodeURIComponent(env.CLUB)}/api/${path}${search}`;
  const cache = caches.default, cacheKey = new Request(target);
  if (cacheSeconds && !init.method) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit.json();
  }
  const r = await fetch(target, { ...init, headers: { "X-API-KEY": env.GLIDING_API_KEY, accept: "application/json", ...(init.headers || {}) } });
  if (!r.ok) {
    let detail = ""; try { const j = await r.json(); detail = j.detail || j.message || ""; } catch (e) { }
    throw new HttpError(502, `gliding.app gaf fout ${r.status}${detail ? ": " + detail : ""}`);
  }
  const data = await r.json();
  if (cacheSeconds && !init.method) {
    ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": `max-age=${cacheSeconds}` } })));
  }
  return data;
}

async function api(req, env, url, ctx) {
  const s = await requireSession(req, env);
  const path = url.pathname.slice("/api/".length);
  const staff = isStaff(s);

  if (req.method === "GET") {
    if (path === "competencies.json") return json(await upstream(env, path, "", {}, ctx, 3600));
    // video's per oefening: { competency_id: [{ id: youtubeId, t: titel }] }, bewaard in KV (niet in de publieke code)
    if (path === "videos.json") return json((await env.KV.get("videos", "json")) || {});
    if (path === "trainings.json") {
      const d = await upstream(env, path, "", {}, ctx, 300);
      return json(staff ? d : d.filter(t => t.user_id === s.uid));
    }
    if (path === "flights.json") {
      const year = +(url.searchParams.get("year") || new Date().getFullYear());
      const d = await upstream(env, path, `?year=${year}`, {}, ctx, 600);
      return json(staff ? d : d.filter(f => f.gezagvoerder_id === s.uid || f.tweede_inzittende_id === s.uid));
    }
    if (path === "competencies/user.json") {
      const uid = +url.searchParams.get("user_id");
      if (!staff && uid !== s.uid) throw new HttpError(403, "Geen toegang");
      return json(await upstream(env, path, `?user_id=${uid}`));
    }
  }

  if (req.method === "POST" && path === "competencies/assign.json") {
    sameOrigin(req, url);
    if (!staff) throw new HttpError(403, "Enkel instructeurs kunnen scores geven");
    const b = await readJson(req);
    // enkel toegelaten velden; de instructeur is altijd de ingelogde persoon
    const body = { user_id: +b.user_id, id: +b.id, score: b.score, date_assigned: b.date_assigned, instructor_id: s.uid };
    if (!body.user_id || !body.id || body.score === undefined) throw new HttpError(400, "Onvolledige score");
    return json(await upstream(env, path, "", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  }

  throw new HttpError(404, "Niet gevonden");
}

// ---------- beheer ----------
async function admin(req, env, url) {
  const s = await getSession(req, env);
  if (!s || s.role !== "beheerder") throw new HttpError(403, "Enkel voor de beheerder");
  const p = url.pathname;

  if (p === "/admin/people" && req.method === "GET") {
    const out = [];
    let cursor;
    do {
      const r = await env.KV.list({ prefix: "person:", cursor });
      for (const k of r.keys) out.push({ email: k.name.slice(7), ...(k.metadata || {}) });
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    return json(out);
  }

  if (req.method !== "POST") throw new HttpError(404, "Niet gevonden");
  sameOrigin(req, url);
  const b = await readJson(req);

  const putPerson = async x => {
    const email = normEmail(x.email), uid = +x.uid, role = x.role, name = String(x.name || "").slice(0, 100);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !uid || !ROLES.includes(role)) throw new HttpError(400, `Ongeldige gegevens voor ${name || email}`);
    const v = { uid, role, name };
    await env.KV.put("person:" + email, JSON.stringify(v), { metadata: v });
    return email;
  };

  if (p === "/admin/person") {
    const email = await putPerson(b);
    if (b.oldEmail && normEmail(b.oldEmail) !== email) await env.KV.delete("person:" + normEmail(b.oldEmail));
    return json({ ok: true });
  }
  if (p === "/admin/delete") {
    await env.KV.delete("person:" + normEmail(b.email));
    return json({ ok: true });
  }
  if (p === "/admin/revoke") {
    const uid = +b.uid;
    if (!uid) throw new HttpError(400, "Ongeldige gebruiker");
    const ver = +(await env.KV.get("ver:" + uid) || 0) + 1;
    await env.KV.put("ver:" + uid, String(ver));
    return json({ ok: true });
  }
  if (p === "/admin/invite") {
    // uitnodiging met een inloglink die 7 dagen geldig is
    const emails = (Array.isArray(b.emails) ? b.emails : []).slice(0, 100).map(normEmail);
    let sent = 0; const errors = [];
    for (const email of emails) {
      const person = await env.KV.get("person:" + email, "json");
      if (!person) { errors.push("onbekend adres"); continue; }
      const token = randomToken();
      await env.KV.put("login:" + await sha(token), JSON.stringify({ ...person, email }), { expirationTtl: INVITE_TTL });
      const ok = await sendLoginMail(env, email, person.name, `${url.origin}/auth/verify?t=${token}`, "", person.role, { from: s.name, site: url.origin });
      if (!ok) { errors.push(`mail naar ${person.name} niet verstuurd`); continue; }
      await env.KV.put("person:" + email, JSON.stringify(person), { metadata: { ...person, invited: new Date().toISOString().slice(0, 10) } });
      sent++;
    }
    return json({ ok: true, sent, errors });
  }
  if (p === "/admin/import") {
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 500) : [];
    let n = 0; const errors = [];
    for (const r of rows) { try { await putPerson(r); n++; } catch (e) { errors.push(e.message); } }
    return json({ ok: true, imported: n, errors });
  }
  throw new HttpError(404, "Niet gevonden");
}
