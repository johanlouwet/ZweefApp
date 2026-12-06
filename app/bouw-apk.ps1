# Bouwt de Android-app (debug-APK) en zet hem als ZweefVoortgang.apk in de projectmap.
# Vereist: Node, Java 21 en de Android SDK met aanvaarde licenties.
# De build gebeurt buiten OneDrive (OneDrive vergrendelt mappen en zou duizenden buildbestanden synchroniseren).
# "Continue": in PowerShell 5.1 zouden waarschuwingen van npm/gradle op stderr anders als fout tellen.
# Fouten van externe programma's worden via $LASTEXITCODE gecontroleerd.
$ErrorActionPreference = "Continue"
$src = $PSScriptRoot
$build = Join-Path $env:LOCALAPPDATA "ZweefVoortgang-build"

$sdk = $env:ANDROID_HOME
if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA "Android\Sdk" }
# Met aanvaarde licenties downloadt Gradle ontbrekende platforms/build-tools zelf
if (-not (Test-Path (Join-Path $sdk "licenses\android-sdk-license"))) {
    Write-Host "Android SDK met aanvaarde licenties niet gevonden in $sdk" -ForegroundColor Red
    Write-Host "Installeer hem eerst, zie README.md in deze map."
    exit 1
}

# Bronbestanden naar de buildmap spiegelen (www volledig, config los)
New-Item -ItemType Directory -Force $build | Out-Null
# /A-:R haalt het Alleen-lezen-kenmerk weg dat OneDrive soms zet (anders kan Capacitor de map niet vervangen)
robocopy (Join-Path $src "www") (Join-Path $build "www") /MIR /A-:R /NFL /NDL /NJH /NJS /NP | Out-Null
foreach ($f in "package.json", "package-lock.json", "capacitor.config.json") {
    if (Test-Path (Join-Path $src $f)) { Copy-Item (Join-Path $src $f) $build -Force }
}
# De app is een doorgeefluik naar de server: weiger te bouwen zonder echt serveradres
if ((Get-Content (Join-Path $build "capacitor.config.json") -Raw) -match "VUL-IN") {
    Write-Host "Vul eerst het serveradres in bij server.url in app\capacitor.config.json" -ForegroundColor Red
    exit 1
}
Get-ChildItem $build -Recurse -Force -Exclude node_modules -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch '\\node_modules\\' -and ($_.Attributes -band [IO.FileAttributes]::ReadOnly) } |
    ForEach-Object { $_.Attributes = $_.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly) }
# Oude webbestanden in het Android-project zelf opruimen; cap sync zet ze opnieuw
$public = Join-Path $build "android\app\src\main\assets\public"
if (Test-Path $public) { Remove-Item $public -Recurse -Force }

Push-Location $build
try {
    npm install --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) { throw "npm install mislukt" }
    if (-not (Test-Path "android")) {
        npx cap add android
        if ($LASTEXITCODE -ne 0) { throw "cap add android mislukt" }
    }
    "sdk.dir=$($sdk -replace '\\','\\')" | Set-Content -Encoding ascii "android\local.properties"

    # Versie: elke build krijgt een hoger versionCode (minuten sinds 2025), zodat Android hem als update ziet
    $now = Get-Date
    $code = [int](($now - [datetime]"2025-01-01").TotalMinutes)
    $name = $now.ToString("yyyy.MM.dd-HHmm")
    $gradle = "android\app\build.gradle"
    (Get-Content $gradle -Raw) -replace 'versionCode \d+', "versionCode $code" -replace 'versionName "[^"]*"', "versionName `"$name`"" |
        Set-Content -Encoding ascii $gradle
    "window.APP_VERSION = `"$name`";" | Set-Content -Encoding ascii "www\version.js"
    npx cap sync android
    # cap sync geeft niet altijd een foutcode, dus controleer het resultaat zelf
    foreach ($f in "index.html", "app.js", "style.css") {
        if (-not (Test-Path (Join-Path $public $f))) { throw "cap sync mislukt: $f ontbreekt in $public" }
    }
    Push-Location android
    try {
        .\gradlew.bat assembleDebug --console=plain
        if ($LASTEXITCODE -ne 0) { throw "Gradle-build mislukt" }
    } finally { Pop-Location }
} finally { Pop-Location }

$out = Join-Path (Split-Path $src) "ZweefVoortgang.apk"
$apk = Join-Path $build "android\app\build\outputs\apk\debug\app-debug.apk"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($apk)
$inApk = $zip.Entries | ForEach-Object FullName
$zip.Dispose()
if ($inApk -notcontains "assets/public/index.html" -or $inApk -notcontains "assets/public/app.js") {
    throw "APK bevat de app niet (assets/public/index.html of app.js ontbreekt)"
}
Copy-Item $apk $out -Force -ErrorAction Stop
Write-Host "Klaar: $out" -ForegroundColor Green
