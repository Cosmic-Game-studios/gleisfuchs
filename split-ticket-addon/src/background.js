// SPDX-License-Identifier: AGPL-3.0-only
// Klick auf das Addon-Symbol: Panel auf bahn.de ein-/ausblenden, sonst bahn.de öffnen.
// Außerdem: mehrere Tickets auf einmal in eigenen Tabs öffnen.

const BAHN_URL = /^https:\/\/(www|int)\.bahn\.de\//;
const MAX_TABS = 4;

chrome.action.onClicked.addListener(async (tab) => {
	if (tab?.id !== undefined && BAHN_URL.test(tab.url ?? "")) {
		try {
			await chrome.tabs.sendMessage(tab.id, { type: "split-ticket:toggle" });
			return;
		} catch {
			// Tab war schon vor der Installation offen: das Skript fehlt dort noch.
			await chrome.tabs.reload(tab.id);
			return;
		}
	}
	await chrome.tabs.create({ url: "https://www.bahn.de/" });
});

/** "Beide Tickets öffnen": Tabs direkt rechts neben dem bahn.de-Tab, der erste davon vorn. */
async function openTabs(urls, opener) {
	const safe = urls.filter((url) => typeof url === "string" && BAHN_URL.test(url)).slice(0, MAX_TABS);
	for (const [index, url] of safe.entries()) {
		await chrome.tabs.create({
			url,
			active: index === 0,
			...(opener ? { index: opener.index + 1 + index, openerTabId: opener.id } : {}),
		});
	}
	return safe.length > 0;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (message?.type !== "split-ticket:open-tabs" || !Array.isArray(message.urls)) return;
	// Nur Anfragen aus unserem eigenen Skript auf bahn.de annehmen.
	if (sender.id !== chrome.runtime.id || !BAHN_URL.test(sender.tab?.url ?? "")) return;
	openTabs(message.urls, sender.tab).then(
		(ok) => sendResponse({ ok }),
		() => sendResponse({ ok: false })
	);
	return true; // Antwort folgt asynchron
});

// ------------------------------------------------------------------ Updates
// Das Addon wird als Ordner geladen; Chrome aktualisiert solche Addons nicht von selbst,
// und nachgeladener Programmcode ist in Manifest V3 nicht erlaubt. Deshalb zwei Schritte:
// 1. Vergleich mit GitHub: Steht dort eine neuere Version, zeigt das Addon das an.
//    Abgerufen wird nur die öffentliche manifest.json – ohne Kennung, ohne Daten über dich.
// 2. Liegt im Ordner auf der Festplatte schon eine neuere Version (durch tools/update.ps1
//    bzw. tools/update.sh, auch zeitgesteuert), lädt sich das Addon selbst neu.
const REPO = "Cosmic-Game-studios/gleisfuchs";
const REMOTE_MANIFEST = `https://raw.githubusercontent.com/${REPO}/main/split-ticket-addon/manifest.json`;
const UPDATE_ALARM = "gleisfuchs-update";
const DISK_CHECK_MINUTES = 5;
const REMOTE_CHECK_MS = 6 * 3600_000;
const UPDATE_KEY = "update"; // { latest, checkedAt, ready } – liest die Oberfläche in content.js
const RELOAD_KEY = "updateReloadTab";

/** Vergleicht zwei Versionen wie "1.18.0": > 0, wenn a neuer ist. */
function compareVersions(a, b) {
	const parts = (version) => String(version ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0);
	const [x, y] = [parts(a), parts(b)];
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
	}
	return 0;
}

async function versionAt(url) {
	const response = await fetch(url, { cache: "no-store", credentials: "omit" });
	if (!response.ok) throw new Error(`Fehler ${response.status}`);
	const version = (await response.json())?.version;
	if (!/^\d+(\.\d+){0,3}$/.test(String(version))) throw new Error("Keine Versionsnummer");
	return version;
}

/** bahn.de-Tabs, in denen das Addon gerade läuft (sie antworten auf die Nachfrage). */
async function activeTabs() {
	const tabs = await chrome.tabs.query({});
	const answers = await Promise.all(
		tabs.map((tab) =>
			chrome.tabs.sendMessage(tab.id, { type: "split-ticket:ping" }).then(
				(answer) => (answer?.ok ? tab.id : null),
				() => null
			)
		)
	);
	return answers.filter((id) => id !== null);
}

/** Lädt das Addon neu; danach wird der angegebene Tab neu geladen, damit es dort wieder läuft. */
async function applyUpdate(tabId) {
	if (tabId !== undefined) await chrome.storage.local.set({ [RELOAD_KEY]: tabId });
	chrome.runtime.reload();
}

async function checkUpdate({ force = false } = {}) {
	const running = chrome.runtime.getManifest().version;
	const saved = (await chrome.storage.local.get(UPDATE_KEY))[UPDATE_KEY] ?? {};
	const state = { latest: saved.latest ?? null, checkedAt: saved.checkedAt ?? 0, ready: null, error: null };

	// Liegt im Ordner schon eine neuere Fassung? Dann neu laden – aber keine laufende
	// Suche und keine Buchung stören: Ist bahn.de offen, wartet das Addon auf einen Klick.
	try {
		const onDisk = await versionAt(chrome.runtime.getURL("manifest.json"));
		if (compareVersions(onDisk, running) > 0) {
			if ((await activeTabs()).length === 0) return applyUpdate();
			state.ready = onDisk;
		}
	} catch {
		// Ordner gerade nicht lesbar (z. B. mitten im Kopieren): beim nächsten Mal wieder.
	}

	const { settings } = await chrome.storage.local.get("settings");
	const wanted = settings?.updateCheck !== false;
	if (wanted && (force || Date.now() - state.checkedAt >= REMOTE_CHECK_MS)) {
		try {
			state.latest = await versionAt(REMOTE_MANIFEST);
		} catch (error) {
			state.error = String(error?.message ?? error);
		}
		state.checkedAt = Date.now();
	}
	if (!wanted) state.latest = null;

	await chrome.storage.local.set({ [UPDATE_KEY]: state });
	const newer = state.ready || (state.latest && compareVersions(state.latest, running) > 0);
	await chrome.action.setBadgeBackgroundColor({ color: "#2340b5" });
	await chrome.action.setBadgeText({ text: newer ? "neu" : "" });
	await chrome.action.setTitle({
		title: newer ? `Gleisfuchs – Version ${state.ready ?? state.latest} verfügbar` : "Gleisfuchs öffnen",
	});
	return state;
}

function scheduleUpdates() {
	chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 1, periodInMinutes: DISK_CHECK_MINUTES });
}

chrome.runtime.onInstalled.addListener(async () => {
	scheduleUpdates();
	// Nach einem Update auf Klick: den Tab neu laden, von dem der Klick kam.
	const tabId = (await chrome.storage.local.get(RELOAD_KEY))[RELOAD_KEY];
	if (tabId !== undefined) {
		await chrome.storage.local.remove(RELOAD_KEY);
		chrome.tabs.reload(tabId).catch(() => {});
	}
	checkUpdate({ force: true }).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
	scheduleUpdates();
	checkUpdate().catch(() => {});
});
chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name === UPDATE_ALARM) checkUpdate().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (sender.id !== chrome.runtime.id || !BAHN_URL.test(sender.tab?.url ?? "")) return;
	if (message?.type === "split-ticket:check-update") {
		checkUpdate({ force: true }).then(
			(state) => sendResponse({ ok: true, state }),
			() => sendResponse({ ok: false })
		);
		return true;
	}
	if (message?.type === "split-ticket:apply-update") {
		sendResponse({ ok: true });
		applyUpdate(sender.tab.id);
	}
});
