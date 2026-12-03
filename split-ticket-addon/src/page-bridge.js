// SPDX-License-Identifier: AGPL-3.0-only
//
// Läuft im Seitenkontext von bahn.de (nicht im abgeschotteten Addon-Kontext). Liest nur mit,
// was die Seite von ihren eigenen Suchanfragen zurückbekommt, und reicht es ans Addon weiter.
// So muss das Addon nicht noch einmal fragen, was bahn.de gerade schon geladen hat.
//
// Es wird nichts verändert, verzögert oder zusätzlich angefragt: Anfragen und Antworten der
// Seite laufen unverändert weiter, hier wird nur zugehört.

(() => {
	"use strict";

	if (window.top !== window || window.__splitTicketBridge) return;
	window.__splitTicketBridge = true;

	// bahn.de schreibt die Adresse relativ ("api/angebote/fahrplan") oder vollständig.
	// recon: bahn.de lädt eine einzelne Fahrt mit aktuellem Preis nach (Klick auf eine Fahrt).
	const WATCH = /(?:^|\/)api\/angebote\/(tagesbestpreis|fahrplan|recon)(?:[?#]|$)/;
	// Laufweg eines Zuges (alle Halte), wenn man eine Fahrt aufklappt. Nur diese eine Adresse.
	const WATCH_RUN = /(?:^|\/)api\/reiseloesung\/fahrt\?(?:.*&)?journeyId=([^&#]+)/;
	const FROM_BRIDGE = "split-ticket-bridge";
	const FROM_ADDON = "split-ticket-addon";
	const KEEP = 24;

	/** Letzte Antworten, falls das Addon erst nach der Suche zuhört. */
	const recent = [];
	const watched = new WeakMap(); // XMLHttpRequest → "tagesbestpreis" | "fahrplan" | "recon"
	const runs = new WeakMap(); // XMLHttpRequest → Fahrtkennung (Laufweg eines Zuges)
	// Alle Anfragen der Seite an ihre Schnittstelle: Solange eine läuft, wartet das Addon.
	// Gemeldet wird nur "läuft" und "fertig" – keine Adresse, kein Inhalt.
	const API = /(?:^|\/)api\//;
	const apiCalls = new WeakSet();

	function activity(busy) {
		window.postMessage({ source: FROM_BRIDGE, type: "activity", busy }, location.origin);
	}

	function share(kind, body, response) {
		const entry = { source: FROM_BRIDGE, kind, body, response, at: Date.now() };
		recent.push(entry);
		if (recent.length > KEEP) recent.shift();
		window.postMessage(entry, location.origin);
	}

	function readJson(value) {
		if (value && typeof value === "object") return value;
		try {
			return JSON.parse(value);
		} catch {
			return null;
		}
	}

	function responseOf(xhr) {
		if (xhr.responseType === "json") return xhr.response;
		if (xhr.responseType === "" || xhr.responseType === "text") return readJson(xhr.responseText);
		return null;
	}

	const { open, send } = XMLHttpRequest.prototype;

	XMLHttpRequest.prototype.open = function (method, url, ...rest) {
		const kind = String(method).toUpperCase() === "POST" && String(url).match(WATCH)?.[1];
		if (kind) watched.set(this, kind);
		else watched.delete(this);
		const run = String(method).toUpperCase() === "GET" && String(url).match(WATCH_RUN)?.[1];
		if (run) runs.set(this, run);
		else runs.delete(this);
		if (API.test(String(url))) apiCalls.add(this);
		else apiCalls.delete(this);
		return open.call(this, method, url, ...rest);
	};

	XMLHttpRequest.prototype.send = function (body) {
		if (apiCalls.has(this)) {
			activity(true);
			this.addEventListener("loadend", () => activity(false), { once: true });
		}
		const run = runs.get(this);
		if (run) {
			this.addEventListener(
				"load",
				() => {
					try {
						if (this.status < 200 || this.status >= 300) return;
						const response = responseOf(this);
						if (response) share("fahrt", { journeyId: decodeURIComponent(run) }, response);
					} catch {
						// Mitlesen darf die Seite nie stören.
					}
				},
				{ once: true }
			);
		}
		const kind = watched.get(this);
		if (kind && typeof body === "string") {
			this.addEventListener(
				"load",
				() => {
					try {
						if (this.status < 200 || this.status >= 300) return;
						const request = readJson(body);
						if (!request) return;
						// Weitere Seiten einer Liste ("früher"/"später") gehen auch mit: Das Addon
						// braucht sie, um diese Fahrten in der Liste wiederzuerkennen.
						const response = responseOf(this);
						if (response) share(kind, request, response);
					} catch {
						// Mitlesen darf die Seite nie stören.
					}
				},
				{ once: true }
			);
		}
		return send.call(this, body);
	};

	window.addEventListener("message", (event) => {
		if (event.source !== window || event.data?.source !== FROM_ADDON) return;
		if (event.data.type === "replay") for (const entry of recent) window.postMessage(entry, location.origin);
	});
})();
