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
