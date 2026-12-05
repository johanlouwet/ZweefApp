"""Bouwt een leerlingen-dashboard (kruistabel oefeningen x scoredagen) uit de gliding.app API.

Gebruik:  python build_dashboard.py            -> schrijft dashboard_leerlingen.html
          python build_dashboard.py --pdf      -> ook voortgang_leerlingen_<datum>.pdf (alle leerlingen)
API-sleutel komt uit de omgevingsvariabele GLIDING_API_KEY of uit .env naast dit script.
"""
import datetime as dt
import json
import os
import sys
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "dashboard_leerlingen.html")
N_DAYS = 5
# Administratieve modules (lidmaatschap, facturatie, statuut) zijn geen oefeningen
EXCLUDE_CLUSTERS = {"LVZC"}

# Voorstel volgende oefeningen
MAIN_CURRICULA = ("Basisopleiding SPL", "DTO")  # bij gelijke stand wint de eerste
LAUNCH_CURRICULA = {"Lierstart": {"lier"}, "Sleepstart": {"sleep"}, "Zelfstart": {"zelf"}}
NEXT_CATS_MAIN = 2  # aantal volgende oefeningen (categorieën) uit het hoofdcurriculum


def is_done(sc):
    return sc is not None and (sc["s"] == 5 or sc["s"] == "assigned")


def propose(student, clusters, methods_flown):
    """Stel per leerling voor wat de instructeur volgende keer uitlegt/herhaalt.

    - herhalen: oefeningen met een score die nog niet beheerst is (briefing, demo, 0-4, ingetrokken)
    - uitleggen: open oefeningen vanaf de verste oefening waarin al iets beheerst is
    - gaten: open punten in oefeningen vóór dat punt
    """
    scores = {x["c"]: x for x in student["scores"]}
    enrolled = {t["cluster"]: t for t in student["trainings"]}
    by_id = {c["id"]: c for c in clusters}

    repeat = []
    for cl in clusters:
        for cat in cl["cats"]:
            for c in cat["comps"]:
                sc = scores.get(c["id"])
                if sc and not is_done(sc):
                    repeat.append({"cluster": cl["name"], "cat": cat["name"], "name": c["name"],
                                   "s": sc["s"], "d": sc["d"]})

    def n_done(cid):
        return sum(is_done(scores.get(c["id"])) for cat in by_id[cid]["cats"] for c in cat["comps"])

    active = [c["id"] for c in clusters if c["id"] in enrolled and enrolled[c["id"]]["status"] != "completed"]
    mains = [cid for cid in active if by_id[cid]["name"] in MAIN_CURRICULA]
    mains.sort(key=lambda cid: (-n_done(cid), MAIN_CURRICULA.index(by_id[cid]["name"])))
    plan = [(mains[0], NEXT_CATS_MAIN)] if mains else []
    for cid in active:
        meth = LAUNCH_CURRICULA.get(by_id[cid]["name"])
        if meth and (meth & methods_flown or n_done(cid)):
            plan.append((cid, 1))

    explain, gaps = [], []
    for cid, n_cats in plan:
        cats = [cat for cat in by_id[cid]["cats"] if cat["comps"]]
        done_idx = [i for i, cat in enumerate(cats) if any(is_done(scores.get(c["id"])) for c in cat["comps"])]
        frontier = max(done_idx) if done_idx else 0
        for cat in cats[:frontier]:
            open_ = [c for c in cat["comps"] if c["id"] not in scores]
            if open_:
                gaps.append({"cluster": by_id[cid]["name"], "cat": cat["name"], "n": len(open_)})
        taken = 0
        for cat in cats[frontier:]:
            open_ = [c["name"] for c in cat["comps"] if c["id"] not in scores]
            if open_:
                explain.append({"cluster": by_id[cid]["name"], "cat": cat["name"], "items": open_,
                                "total": len(cat["comps"])})
                taken += 1
                if taken == n_cats:
                    break
    return {"explain": explain, "repeat": repeat, "gaps": gaps}


def load_env():
    path = os.path.join(HERE, ".env")
    if os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.strip().split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


load_env()
KEY = os.environ.get("GLIDING_API_KEY")
CLUB = os.environ.get("GLIDING_CLUB", "bzc")
BASE = f"https://admin.gliding.app/club/{CLUB}/api"
if not KEY:
    sys.exit("GLIDING_API_KEY ontbreekt (zet hem in .env of als omgevingsvariabele)")


def get(path):
    req = urllib.request.Request(f"{BASE}/{path}", headers={"X-API-KEY": KEY, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def main():
    today = dt.date.today()
    print("Ophalen catalogus, opleidingen, vluchten...")
    catalog = get("competencies.json")
    trainings = get("trainings.json")
    flights = get(f"flights.json?year={today.year}") + get(f"flights.json?year={today.year - 1}")

    # Catalogus: clusters -> categorieën -> oefeningen
    clusters, comp_cluster = [], {}
    for cl in sorted(catalog, key=lambda c: c["order"]):
        if cl["name"] in EXCLUDE_CLUSTERS:
            continue
        cats = []
        for i, cat in enumerate(sorted(cl["categories"], key=lambda c: c["order"])):
            comps = [
                {"id": c["id"], "name": (c["label"] or c["unique_key"]).strip(), "scoring": c["scoring"]}
                for c in sorted(cat["competencies"], key=lambda c: c["order"])
            ]
            for c in comps:
                comp_cluster[c["id"]] = cl["id"]
            cats.append({"name": (cat["label"] or cat["name"] or f"Blok {i + 1}").strip(), "comps": comps})
        clusters.append({"id": cl["id"], "name": cl["name"], "cats": cats})

    # Leerlingen = iedereen met een opleiding
    students = {}
    for t in trainings:
        s = students.setdefault(t["user_id"], {"id": t["user_id"], "name": t["user_name"], "trainings": []})
        s["trainings"].append({"cluster": t["cluster_id"], "status": t["status"], "started": t["started_date"]})

    print(f"Ophalen scores voor {len(students)} leerlingen...")
    with ThreadPoolExecutor(8) as ex:
        results = dict(zip(students, ex.map(lambda uid: get(f"competencies/user.json?user_id={uid}"), students)))

    # Vluchten per leerling per dag
    fl = defaultdict(lambda: defaultdict(lambda: {"n": 0, "min": 0}))
    methods = defaultdict(set)
    for f in flights:
        if f.get("is_deleted"):
            continue
        for uid in {f.get("gezagvoerder_id"), f.get("tweede_inzittende_id")}:
            if uid in students:
                methods[uid].add(f.get("start_methode"))
                d = fl[uid][f["datum"]]
                d["n"] += 1
                d["min"] += f.get("vluchtduur") or 0

    for uid, s in students.items():
        s["scores"] = [
            {
                "c": r["competency_id"],
                "s": r["score"],
                "d": r["date_assigned"],
                "i": r["instructor_name"] or "",
                "r": r["remark"] or "",
            }
            for r in results[uid]
            if r["competency_id"] in comp_cluster
        ]
        s["flights"] = dict(fl.get(uid, {}))
        dates = sorted({x["d"] for x in s["scores"] if x["d"]}, reverse=True)
        s["lastChange"] = dates[0] if dates else None
        s["proposal"] = propose(s, clusters, methods[uid])

    data = {
        "generated": dt.datetime.now().strftime("%d/%m/%Y %H:%M"),
        "club": CLUB.upper(),
        "nDays": N_DAYS,
        "clusters": clusters,
        "students": sorted(students.values(), key=lambda s: s["name"].lower()),
    }
    tpl = open(os.path.join(HERE, "dashboard_template.html"), encoding="utf-8").read()
    payload = json.dumps(data, ensure_ascii=False).replace("</", "<\\/")
    open(OUT, "w", encoding="utf-8").write(tpl.replace("/*__DATA__*/null", payload))
    print(f"Klaar: {OUT}")
    if "--pdf" in sys.argv:
        export_pdf()


BROWSERS = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
]


def export_pdf():
    """Print alle leerlingen (één per pagina) naar PDF via headless Edge/Chrome."""
    import pathlib
    import subprocess
    import tempfile

    browser = next((b for b in BROWSERS if os.path.exists(b)), None)
    if not browser:
        sys.exit("Geen Edge of Chrome gevonden voor PDF-export")
    pdf = os.path.join(HERE, f"voortgang_leerlingen_{dt.date.today():%Y-%m-%d}.pdf")
    url = pathlib.Path(OUT).as_uri() + "#print"
    with tempfile.TemporaryDirectory() as profile:
        subprocess.run(
            [browser, "--headless=new", "--disable-gpu", f"--user-data-dir={profile}",
             "--no-pdf-header-footer", "--virtual-time-budget=10000",
             f"--print-to-pdf={pdf}", url],
            check=True, capture_output=True, timeout=180,
        )
    print(f"PDF: {pdf}")


if __name__ == "__main__":
    main()
