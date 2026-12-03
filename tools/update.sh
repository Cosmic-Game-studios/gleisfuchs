#!/usr/bin/env sh
# Holt die neueste Fassung von Gleisfuchs von GitHub in diesen Ordner.
# Mit Git (Ordner per "git clone" angelegt): git pull. Sonst: ZIP laden und den Addon-Ordner ersetzen.
# Das Addon merkt innerhalb von fünf Minuten, dass eine neuere Fassung im Ordner liegt, und
# lädt sich neu (ist bahn.de offen: erst nach einem Klick auf "Jetzt aktivieren").
# Regelmäßig ausführen, z. B. stündlich per cron:  0 * * * * /pfad/zu/gleisfuchs/tools/update.sh
set -eu
REPO="Cosmic-Game-studios/gleisfuchs"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if [ -d "$ROOT/.git" ]; then
	git -C "$ROOT" pull --ff-only --quiet origin main
else
	TMP="$(mktemp -d)"
	trap 'rm -rf "$TMP"' EXIT
	curl -fsSL "https://github.com/$REPO/archive/refs/heads/main.zip" -o "$TMP/main.zip"
	unzip -q "$TMP/main.zip" -d "$TMP"
	NEW="$TMP/gleisfuchs-main/split-ticket-addon"
	[ -f "$NEW/manifest.json" ] || { echo "Download unvollständig." >&2; exit 1; }
	cp -R "$NEW/." "$ROOT/split-ticket-addon/"
fi
echo "Gleisfuchs: Ordner ist auf dem Stand von GitHub ($(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$ROOT/split-ticket-addon/manifest.json"))."
