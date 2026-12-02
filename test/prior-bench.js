// Vergleichsmessung fürs Lernen: Dieselbe Strecke wird an mehreren "Tagen" geprüft. Die Preise
// schwanken von Tag zu Tag – bei manchen Teilstrecken kaum, bei anderen stark. Gelernt wird
// genau wie im Addon (gleitender Mittelwert, dazu die mittlere Abweichung). Am letzten Tag
// zählt, wie viele Anfragen die Suche braucht und ob sie die beste Aufteilung findet:
// ohne Lernen, nur mit Mittelwert, mit Mittelwert und Schwankung.
// Start: node test/prior-bench.js
const fs = require("node:fs");
const path = require("node:path");
const Core = require("../split-ticket-addon/src/core.js");

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/dbweb-refresh-journey.json"), "utf8"));
const base = fixture.verbindungen[0];
const OPTS = { travelClass: 2, bahnCard: null, age: null, deutschlandTicket: false };
const extIdOf = (lid) => lid.match(/@L=(\d+)/)[1];

function slice(fromExtId, toExtId, price) {
	const abschnitte = [];
	let started = false;
	for (const abschnitt of base.verbindungsAbschnitte) {
		let halte = abschnitt.halte;
		const fromIndex = halte.findIndex((h) => h.extId === fromExtId);
		if (!started && fromIndex !== -1 && fromIndex < halte.length - 1) {
			started = true;
			halte = halte.slice(fromIndex);
		}
		if (!started) continue;
		const toIndex = halte.findIndex((h, i) => i > 0 && h.extId === toExtId);
		if (toIndex !== -1) halte = halte.slice(0, toIndex + 1);
		abschnitte.push({ ...abschnitt, halte, abfahrtsZeitpunkt: halte[0].abfahrtsZeitpunkt, ankunftsZeitpunkt: halte.at(-1).ankunftsZeitpunkt });
		if (toIndex !== -1) break;
	}
	return { verbindungsAbschnitte: abschnitte, angebotsPreis: { betrag: price, waehrung: "EUR" } };
}

function rng(seed) {
	let s = seed >>> 0;
	return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
const round = (x) => Math.max(4.99, Math.round(x) - 0.01);
const DAYS = 6; // fünf zum Lernen, der sechste zählt

/** Lernen wie in content.js (learnFrom / learnedPriors). */
function learn(store, observations) {
	for (const { key, ratio } of observations) {
		if (!Number.isFinite(ratio)) continue;
		const value = Math.min(3, Math.max(0.1, ratio));
		const known = store[key];
		store[key] = known
			? { r: known.r * 0.7 + value * 0.3, d: (known.d ?? 0) * 0.7 + Math.abs(value - known.r) * 0.3, n: known.n + 1 }
			: { r: value, d: 0, n: 1 };
	}
}
const priorsOf = (store, withSpread) =>
	Object.fromEntries(
		Object.entries(store).map(([key, entry]) => [
			key,
			withSpread ? { r: entry.r, s: entry.n < 2 ? 0.2 : entry.d } : entry.r,
		])
	);

async function trial(seed, maxSplitPoints, mode) {
	const rand = rng(seed);
	const P = round(40 + rand() * 90);
	const verbindung = { ...base, angebotsPreis: { betrag: P, waehrung: "EUR" } };
	const journey = Core.normalizeJourney(verbindung);
	const points = Core.limitSplitPoints(Core.extractSplitPoints(journey), maxSplitPoints, journey);
	const ids = [journey.legs[0].from.extId, ...points.map((p) => p.station.extId), journey.legs.at(-1).to.extId];
	const startAt = Date.parse(journey.legs[0].departure);
	const span = Date.parse(journey.legs.at(-1).arrival) - startAt;
	const times = [0, ...points.map((p) => (Date.parse(p.arrival) - startAt) / span), 1];
	const END = ids.length - 1;

	// Grundpreis je Teilstrecke: ein, zwei günstige Bahnhöfe; dazu, wie stark er täglich schwankt.
	const hub = 1 + Math.floor(rand() * (END - 1));
	const basePrice = new Map();
	const swing = new Map();
	for (let a = 0; a < END; a++) {
		for (let b = a + 1; b <= END; b++) {
			const share = times[b] - times[a];
			const cheap = a === hub || b === hub ? 0.5 + 0.2 * rand() : 0.85 + 0.4 * rand();
			basePrice.set(`${a}-${b}`, P * (0.12 + 0.9 * share) * cheap);
			swing.set(`${a}-${b}`, rand() < 0.35 ? 0.45 : 0.05);
		}
	}

	const store = {};
	let last = null;
	for (let day = 1; day <= DAYS; day++) {
		const table = new Map();
		for (const [key, value] of basePrice) {
			table.set(key, round(value * (1 + swing.get(key) * (2 * rand() - 1))));
		}
		table.set(`0-${END}`, P);
		const price = (a, b) => table.get(`${a}-${b}`);
		let requests = 0;
		const api = {
			search: async (body) => {
				requests++;
				const from = extIdOf(body.abfahrtsHalt), to = extIdOf(body.ankunftsHalt);
				return { verbindungen: [slice(from, to, price(ids.indexOf(from), ids.lastIndexOf(to)))] };
			},
		};
		const priors = mode === "ohne" ? null : priorsOf(store, mode === "schwankung");
		const result = await Core.analyze({
			verbindung, opts: OPTS, api, sleep: async () => {}, maxSplitPoints,
			multi: false, maxCombos: 0, stopGain: 1, priors,
		});
		learn(store, result.observations);
		// Bestes Ergebnis mit zwei Tickets – das ist, was diese Suche finden kann.
		let optimum = P;
		for (let node = 1; node < END; node++) optimum = Math.min(optimum, price(0, node) + price(node, END));
		last = { requests, regret: (result.options[0]?.total ?? P) - optimum };
	}
	return last;
}

async function main() {
	const rows = [];
	for (const points of [5, 12]) {
		for (const mode of ["ohne", "mittelwert", "schwankung"]) {
			let requests = 0, hit = 0, regret = 0;
			const N = 300;
			for (let seed = 1; seed <= N; seed++) {
				const t = await trial(seed * 7919 + points, points, mode);
				requests += t.requests;
				hit += t.regret < 1.005 ? 1 : 0; // stopGain 1 €: bis dahin gilt es als gefunden
				regret += Math.max(0, t.regret);
			}
			rows.push({ Bahnhöfe: points, Lernen: mode, "Anfragen ⌀": (requests / N).toFixed(2), "gefunden %": ((100 * hit) / N).toFixed(0), "entgangen ⌀ €": (regret / N).toFixed(2) });
		}
	}
	console.table(rows);
}
main();
