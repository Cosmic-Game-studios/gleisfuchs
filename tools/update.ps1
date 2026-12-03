# Holt die neueste Fassung von Gleisfuchs von GitHub in diesen Ordner (Windows).
# Mit Git (Ordner per "git clone" angelegt): git pull. Sonst: ZIP laden und den Addon-Ordner ersetzen.
# Das Addon merkt innerhalb von fünf Minuten, dass eine neuere Fassung im Ordner liegt, und
# lädt sich neu (ist bahn.de offen: erst nach einem Klick auf "Jetzt aktivieren").
#
#   powershell -ExecutionPolicy Bypass -File tools\update.ps1              einmal aktualisieren
#   powershell -ExecutionPolicy Bypass -File tools\update.ps1 -Einrichten  stündlich automatisch (Aufgabenplanung)
#   powershell -ExecutionPolicy Bypass -File tools\update.ps1 -Entfernen   Automatik wieder abschalten
param([switch]$Einrichten, [switch]$Entfernen)

$ErrorActionPreference = "Stop"
$Repo = "Cosmic-Game-studios/gleisfuchs"
$Root = Split-Path -Parent $PSScriptRoot
$Task = "Gleisfuchs Update"

if ($Entfernen) {
	schtasks /Delete /TN $Task /F | Out-Null
	Write-Host "Automatisches Update abgeschaltet."
	exit 0
}
if ($Einrichten) {
	$Command = "powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`""
	schtasks /Create /TN $Task /TR $Command /SC HOURLY /F | Out-Null
	Write-Host "Eingerichtet: Windows holt jede Stunde die neueste Fassung (Aufgabe '$Task')."
}

if (Test-Path (Join-Path $Root ".git")) {
	git -C $Root pull --ff-only --quiet origin main
	if ($LASTEXITCODE -ne 0) { throw "git pull ist fehlgeschlagen." }
} else {
	$Tmp = Join-Path ([IO.Path]::GetTempPath()) ("gleisfuchs-" + [Guid]::NewGuid())
	New-Item -ItemType Directory -Path $Tmp | Out-Null
	try {
		$Zip = Join-Path $Tmp "main.zip"
		Invoke-WebRequest -Uri "https://github.com/$Repo/archive/refs/heads/main.zip" -OutFile $Zip -UseBasicParsing
		Expand-Archive -Path $Zip -DestinationPath $Tmp
		$New = Join-Path $Tmp "gleisfuchs-main\split-ticket-addon"
		if (-not (Test-Path (Join-Path $New "manifest.json"))) { throw "Download unvollständig." }
		Copy-Item -Path (Join-Path $New "*") -Destination (Join-Path $Root "split-ticket-addon") -Recurse -Force
	} finally {
		Remove-Item -Path $Tmp -Recurse -Force -ErrorAction SilentlyContinue
	}
}
$Version = (Get-Content (Join-Path $Root "split-ticket-addon\manifest.json") -Raw | ConvertFrom-Json).version
Write-Host "Gleisfuchs: Ordner ist auf dem Stand von GitHub ($Version)."
