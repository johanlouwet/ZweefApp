# Zweef Voortgang: Android-app

Toont per leerling het voorstel voor de volgende les en de kruistabel van oefeningen × laatste 5 scoredagen.
De app haalt de gegevens live op uit gliding.app. De API-sleutel vul je in de app in (⚙ Instellingen) en blijft op het toestel.
De laatste stand wordt lokaal bewaard, zodat de app ook zonder netwerk de vorige gegevens toont.

## Eenmalig: Android SDK installeren

**Optie A: Android Studio (makkelijkst).** Installeer Android Studio en doorloop de setup-wizard. Die installeert de SDK in
`%LOCALAPPDATA%\Android\Sdk`. Open daarna *SDK Manager* en vink **Android 15 (API 35)** aan.

**Optie B: enkel command-line tools.**
1. Download *Command line tools only* voor Windows: https://developer.android.com/studio#command-tools
2. Pak uit naar `%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest` (zodat `...\latest\bin\sdkmanager.bat` bestaat).
3. In PowerShell:
   ```powershell
   $sdk = "$env:LOCALAPPDATA\Android\Sdk"
   & "$sdk\cmdline-tools\latest\bin\sdkmanager.bat" --sdk_root=$sdk --licenses      # lees en aanvaard de licenties
   & "$sdk\cmdline-tools\latest\bin\sdkmanager.bat" --sdk_root=$sdk "platform-tools" "platforms;android-35" "build-tools;35.0.0"
   ```

## APK bouwen

```powershell
cd app
.\bouw-apk.ps1
```
Resultaat: `ZweefVoortgang.apk` in de projectmap. De eerste keer downloadt Gradle nog een paar honderd MB.

## Installeren op de telefoon

- Kopieer `ZweefVoortgang.apk` naar de telefoon (USB, Google Drive, mail aan jezelf) en open hem.
  Android vraagt eenmalig om installatie uit deze bron toe te staan.
- Of met USB-debugging aan: `adb install -r ZweefVoortgang.apk`.

## Aanpassen

- Schermen en logica: `www/index.html`, `www/style.css`, `www/app.js`. De regels voor het voorstel staan bovenaan `app.js`.
- Na elke wijziging opnieuw `.\bouw-apk.ps1` en de APK opnieuw installeren (gegevens en sleutel blijven bewaard).
- Snel testen zonder telefoon: open `www/index.html` in een browser.
