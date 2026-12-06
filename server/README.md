# Zweef Voortgang: server (Cloudflare Worker)

De server bewaart de gliding.app API-sleutel, regelt het inloggen en serveert de web-app (`../app/www`).

## Hoe inloggen werkt

1. Iemand vult op de site het e-mailadres in.
2. Is het adres gekend (beheerscherm), dan krijgt die een mail met een **eenmalige link** (en voor instructeurs een **6-cijferige code** voor de Android-app). Beide zijn 30 minuten geldig.
3. Na het klikken (of de code ingeven) is men **30 dagen** ingelogd via een HttpOnly-cookie.

| Rol | Ziet | Mag | Waar |
|---|---|---|---|
| leerling | enkel eigen opleiding, vluchten en scores | lezen | enkel website |
| instructeur | alle leerlingen | scores geven (op eigen naam) | website en app |
| beheerder | als instructeur + beheerscherm | e-mailadressen en toegang beheren | website en app |

De filtering gebeurt op de server: een leerling krijgt de gegevens van anderen nooit binnen.

## Eenmalig opzetten

Vereist: een gratis [Cloudflare](https://dash.cloudflare.com/sign-up)-account en een gratis [Brevo](https://www.brevo.com)-account met een geverifieerd afzenderadres.

```powershell
cd server
npx wrangler login                                 # opent de browser
npx wrangler kv namespace create KV                # zet het getoonde id in wrangler.toml
npx wrangler secret put GLIDING_API_KEY            # API-sleutel van gliding.app
npx wrangler secret put BREVO_API_KEY              # Brevo: SMTP & API > API keys
npx wrangler secret put SENDER_EMAIL               # het geverifieerde afzenderadres
npx wrangler secret put ADMIN_UIDS                 # jouw gliding.app-id (bv. 361)
npx wrangler deploy
```

Daarna: zet je eigen adres als eerste persoon in de opslag (zodat je kunt inloggen), log in en importeer de rest via **Account → Beheer → Importeren**:

```powershell
npx wrangler kv key put "person:jouw@adres" '{"uid":361,"role":"instructeur","name":"Jouw Naam"}' --binding KV --remote --metadata '{"uid":361,"role":"instructeur","name":"Jouw Naam"}'
```

## Lokaal testen

Maak `server/.dev.vars` (staat in `.gitignore`):
```
GLIDING_API_KEY=...
ADMIN_UIDS=361
DEV_LOG_LINKS=1
```
`npx wrangler dev` start op http://127.0.0.1:8787. Zonder `BREVO_API_KEY` worden inloglinks en codes in het logboek getoond in plaats van gemaild.
