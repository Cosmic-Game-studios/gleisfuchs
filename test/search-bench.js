// Vergleichsmessung für die Suche: viele erfundene Preisgefüge auf der aufgezeichneten
// Fahrt Berlin → Köln. Zählt, wie viele Teilstrecken die Suche anfragt und ob sie die
// günstigste Aufteilung unter den geprüften Bahnhöfen findet.
// Start: node test/search-bench.js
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

// Preisgefüge: liefern price(a, b, shareOfTime, sections[]) für Knoten a < b.
const MODELS = {
	// Alles kostet anteilig – Teilen lohnt nie.
	anteilig: (rand, P) => (a, b, share) => round(P * (0.25 + 0.8 * share)),
	// Sockelpreis je Ticket, sonst anteilig mit Rauschen.
	sockel: (rand, P) => {
		const noise = new Map();
		return (a, b, share) => {
			const key = `${a}-${b}`;
			if (!noise.has(key)) noise.set(key, 0.75 + 0.6 * rand());
			return round(Math.max(17.99, P * share * noise.get(key)));
		};
	},
	// Ein voller Abschnitt verteuert alles, was über ihn fährt (das übliche Muster bei Sparpreisen).
	auslastung: (rand, P) => {
		const busy = Array.from({ length: 16 }, () => (rand() < 0.3 ? 1.6 + rand() : 0.5 + 0.3 * rand()));
		return (a, b, share, from, to) => {
			let peak = 0;
			for (let i = from; i < to; i++) peak = Math.max(peak, busy[i % busy.length]);
			return round(Math.max(9.99, P * 0.5 * peak * (0.3 + 0.7 * share)));
		};
	},
	// Ein Bahnhof mit günstigen Tickets in beide Richtungen.
	knoten: (rand, P) => {
		const hub = 1 + Math.floor(rand() * 5);
		return (a, b, share) => round(P * (0.3 + 0.75 * share) * (a === hub || b === hub ? 0.45 + 0.2 * rand() : 1));
	},
};

async function trial(model, seed, maxSplitPoints, maxCombos, extra) {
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
	const priceOf = MODELS[model](rand, P);
	const table = new Map();
	const price = (a, b) => {
		const key = `${a}-${b}`;
		if (!table.has(key)) table.set(key, a === 0 && b === END ? P : priceOf(a, b, times[b] - times[a], a, b));
		return table.get(key);
	};
	for (let a = 0; a < END; a++) for (let b = a + 1; b <= END; b++) price(a, b); // feste Reihenfolge der Zufallszahlen
	const optimum = Core.cheapestPath(END, price).total;

	let requests = 0;
	const api = {
		search: async (body) => {
			requests++;
			const from = extIdOf(body.abfahrtsHalt), to = extIdOf(body.ankunftsHalt);
			return { verbindungen: [slice(from, to, price(ids.indexOf(from), ids.lastIndexOf(to)))] };
		},
	};
	const result = await Core.analyze({ verbindung, opts: OPTS, api, sleep: async () => {}, maxSplitPoints, maxCombos, ...extra });
	const found = result.options[0]?.total ?? P;
	return { requests, regret: found - optimum, saving: P - optimum, P };
}

async function main() {
	const extra = process.argv[2] ? JSON.parse(process.argv[2]) : {};
	const rows = [];
	for (const [points, combos] of [[5, 4], [12, 8]]) {
		for (const model of Object.keys(MODELS)) {
			let requests = 0, hit = 0, regret = 0, worst = 0, saving = 0;
			const N = 200;
			for (let seed = 1; seed <= N; seed++) {
				const t = await trial(model, seed * 7919 + points, points, combos, extra);
				requests += t.requests;
				hit += t.regret < 0.005 ? 1 : 0;
				regret += t.regret;
				worst = Math.max(worst, t.regret);
				saving += t.saving;
			}
			rows.push({ Bahnhöfe: points, Gefüge: model, "Anfragen ⌀": (requests / N).toFixed(1), "Optimum %": ((100 * hit) / N).toFixed(0), "entgangen ⌀ €": (regret / N).toFixed(2), "entgangen max €": worst.toFixed(2), "möglich ⌀ €": (saving / N).toFixed(2) });
		}
	}
	console.table(rows);
}
main();
