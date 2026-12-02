// SPDX-License-Identifier: AGPL-3.0-only
//
// Schreibt auf der Ergebnisliste von bahn.de zu jeder Fahrt die typische Verspätung des
// Zuges dazu. Die Werte stammen aus einer mitgelieferten Tabelle (delay-data.js); dafür
// geht keine einzige Anfrage ins Netz. Abschaltbar in den Einstellungen des Addons.

(() => {
	"use strict";

	if (window.top !== window) return;

	const Core = globalThis.SplitCore;
	const data = globalThis.SplitDelayData;
	if (!Core || !data) return;

	// Aufbau der Ergebnisliste von bahn.de (Stand Dezember 2026).
	const ITEM = ".reiseloesung__item";
	const TRAIN = ".test-verbindungsabschnittVisualisierung-verkehrsmittelText";
	const TIMES = ".reiseplan__zeiten";
	const MARK = "split-ticket-delay";

	let enabled = true;

	function buildLabel(entry, train) {
		const label = document.createElement("span");
		label.className = MARK;
		label.dataset.train = train;
		label.textContent = Core.delayLabel(entry);
		label.title =
			`${train}: im Schnitt ${entry.mean} Min Verspätung, ${entry.onTime} % der Halte pünktlich ` +
			`(weniger als 6 Min). Durchschnitt aus ${data.months} Monaten bis ${data.until}, ` +
			"keine Vorhersage für deinen Reisetag. Quelle: offene Daten der Deutschen Bahn " +
			"(piebro/deutsche-bahn-data, CC BY 4.0). Angezeigt vom Split-Ticket-Addon.";
		// Die Seite gehört bahn.de: eigene Schrift- und Farbwerte direkt am Element.
		label.style.cssText =
			// Die Zeile ist bei bahn.de ein Flex-Container: nicht strecken, nicht umbrechen.
			"display:inline-block;flex:none;align-self:center;margin:0 0 0 8px;padding:1px 7px;border-radius:4px;" +
			"font:500 12px/1.5 system-ui,sans-serif;white-space:nowrap;cursor:help;" +
			(entry.mean >= 10
				? "background:#fff1d6;color:#7a4b00;"
				: "background:#eef0f3;color:#3c414b;");
		return label;
	}

	function annotate() {
		for (const item of document.querySelectorAll(ITEM)) {
			// Für die Ankunft zählt der letzte Zug der Fahrt.
			const trains = [...item.querySelectorAll(TRAIN)].map((node) => node.textContent.trim());
			const train = enabled ? (trains.at(-1) ?? "") : "";
			const old = item.querySelector(`.${MARK}`);
			if ((old?.dataset.train ?? "") === train && (old || !train)) continue;

			old?.remove();
			const entry = train && Core.typicalDelay(data, train);
			if (entry) item.querySelector(TIMES)?.append(buildLabel(entry, train));
		}
	}

	// bahn.de baut die Liste ohne Neuladen um: nach Änderungen kurz warten, dann nachtragen.
	let timer = 0;
	const schedule = () => {
		clearTimeout(timer);
		timer = setTimeout(annotate, 300);
	};
	new MutationObserver(schedule).observe(document.documentElement, {
		childList: true,
		subtree: true,
	});

	const apply = (settings) => {
		enabled = settings?.showDelays !== false;
		annotate();
	};
	chrome.storage.local.get("settings").then(({ settings }) => apply(settings));
	chrome.storage.onChanged?.addListener((changes) => {
		if (changes.settings) apply(changes.settings.newValue);
	});
})();
