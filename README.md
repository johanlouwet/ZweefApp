# ZweefApp

Tools om de voortgang van leerling-zweefvliegers op te volgen, met gegevens uit de [gliding.app](https://gliding.app) club-API.

- **Android-app** ([`app/`](app/)): per leerling een voorstel voor de volgende les en een kruistabel van oefeningen × laatste 5 scoredagen. Scores kun je met een tik verhogen en op naam van een instructeur bewaren in gliding.app. Bouwen en installeren: zie [`app/README.md`](app/README.md).
- **Dashboard en PDF** ([`build_dashboard.py`](build_dashboard.py)): dezelfde gegevens als HTML-dashboard (`python build_dashboard.py`) of als PDF met alle leerlingen (`python build_dashboard.py --pdf`).

## Configuratie

De API-sleutel staat nooit in de code.

- Python-script: maak een bestand `.env` naast het script met
  ```
  GLIDING_API_KEY=...
  GLIDING_CLUB=bzc
  ```
- App: vul de sleutel in via ⚙ Instellingen. Hij blijft op het toestel.

Gegenereerde dashboards en PDF's bevatten persoonsgegevens van leerlingen. Ze staan in `.gitignore` en horen niet in deze repository.
