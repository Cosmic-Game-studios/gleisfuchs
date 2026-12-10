// Tests der Kernlogik gegen eine echte, aufgezeichnete bahn.de-Antwort
// (Berlin Hbf → Köln Hbf, ICE 101 + IC 2040, aus den Fixtures von db-vendo-client).
// Start: node --test test/core.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Core = require("../split-ticket-addon/src/core.js");

const fixture = JSON.parse(
	fs.readFileSync(path.join(__dirname, "fixtures/dbweb-refresh-journey.json"), "utf8")
);
const verbindung = fixture.verbindungen[0];
const OPTS = { travelClass: 2, bahnCard: null, age: null, deutschlandTicket: false };
const extIdOf = (lid) => lid.match(/@L=(\d+)/)[1];

/** Schneidet aus der Originalverbindung die Teilstrecke from → to heraus. */
function sliceVerbindung(fromExtId, toExtId, price) {
	const abschnitte = [];
	let started = false;

	for (const abschnitt of verbindung.verbindungsAbschnitte) {
		let halte = abschnitt.halte;
		const fromIndex = halte.findIndex((h) => h.extId === fromExtId);
		// Der Startbahnhof zählt nicht, wenn er nur das Ende dieses Abschnitts ist.
		if (!started && fromIndex !== -1 && fromIndex < halte.length - 1) {
			started = true;
			halte = halte.slice(fromIndex);
		}
		if (!started) continue;

		const toIndex = halte.findIndex((h, i) => i > 0 && h.extId === toExtId);
		if (toIndex !== -1) halte = halte.slice(0, toIndex + 1);

		abschnitte.push({
			...abschnitt,
			halte,
			abfahrtsZeitpunkt: halte[0].abfahrtsZeitpunkt,
			ankunftsZeitpunkt: halte.at(-1).ankunftsZeitpunkt,
		});
		if (toIndex !== -1) break;
	}

	return {
		verbindungsAbschnitte: abschnitte,
		...(price !== null && { angebotsPreis: { betrag: price, waehrung: "EUR" } }),
	};
}

function createApi(priceFor) {
	const calls = [];
	return {
		calls,
		getVerbindung: async () => ({
			hinfahrtDatum: "2024-12-18T00:22:00",
			hinfahrtRecon: verbindung.ctxRecon,
		}),
		recon: async (body) => {
			calls.push({ type: "recon", body });
			return fixture;
		},
		search: async (body) => {
			calls.push({ type: "search", body });
			const from = extIdOf(body.abfahrtsHalt);
			const to = extIdOf(body.ankunftsHalt);
			const result = priceFor(from, to);
			if (result instanceof Error) throw result;

			// Ein falscher Treffer davor: gleiche Strecke, anderer Zug.
			const decoy = sliceVerbindung(from, to, 1);
			decoy.verbindungsAbschnitte = decoy.verbindungsAbschnitte.map((a) => ({
				...a,
				verkehrsmittel: { ...a.verkehrsmittel, name: "ICE 9999" },
			}));
			return { verbindungen: [decoy, sliceVerbindung(from, to, result)] };
		},
	};
}

const run = (api, opts = OPTS, extra = {}) =>
	Core.analyze({ vbid: "x", opts, api, sleep: async () => {}, ...extra });

test("parseVbid liest die ID aus Link, Teilen-Text und blanker ID", () => {
	const id = "9dd9db26-4ffc-411c-b79c-e82bf5338989";
	assert.equal(Core.parseVbid(`https://www.bahn.de/buchung/start?vbid=${id}`), id);
	assert.equal(Core.parseVbid(`Schau mal: https://www.bahn.de/buchung/start?vbid=${id} Gruß`), id);
	assert.equal(Core.parseVbid(id), id);
	assert.equal(Core.parseVbid("https://www.bahn.de/"), null);
});

test("normalizeJourney liest Züge, Halte und Preis aus der echten Antwort", () => {
	const journey = Core.normalizeJourney(verbindung);
	assert.deepEqual(journey.legs.map((leg) => leg.name), ["ICE 101", "IC 2040"]);
	assert.equal(journey.legs[0].from.name, "Berlin Hbf");
	assert.equal(journey.legs.at(-1).to.name, "Köln Hbf");
	assert.equal(journey.legs[0].departure, "2024-12-18T00:22:00");
	assert.equal(journey.price, 27.99);
});

test("ein Teilpreis gilt nicht als Preis", () => {
	assert.equal(Core.normalizeJourney({ ...verbindung, hasTeilpreis: true }).price, null);
});

test("extractSplitPoints: Zwischenhalte und Umsteigebahnhof, ohne Start und Ziel", () => {
	const journey = Core.normalizeJourney(verbindung);
	const points = Core.extractSplitPoints(journey);
	const names = points.map((p) => p.station.name);

	assert.equal(points.length, 12); // 11 Zwischenhalte des ICE + Umstieg in Dortmund
	assert.ok(!names.includes("Berlin Hbf"));
	assert.ok(!names.includes("Köln Hbf"));
	assert.equal(new Set(names).size, names.length);

	const dortmund = points.find((p) => p.station.name === "Dortmund Hbf");
	assert.deepEqual(dortmund.firstTrains, ["ICE101"]);
	assert.deepEqual(dortmund.secondTrains, ["IC2040"]);
	assert.equal(dortmund.arrival, "2024-12-18T05:21:00");
	assert.equal(dortmund.departure, "2024-12-18T05:36:00");

	const potsdam = points.find((p) => p.station.name === "Potsdam Hbf");
	assert.deepEqual(potsdam.firstTrains, ["ICE101"]);
	assert.deepEqual(potsdam.secondTrains, ["ICE101", "IC2040"]);
});

test("analyze findet die günstigere Aufteilung und ignoriert teurere", async () => {
	const DORTMUND = "8000080";
	const api = createApi((from, to) => {
		if (to === DORTMUND) return 12.99; // Berlin → Dortmund
		if (from === DORTMUND) return 9.99; // Dortmund → Köln
		return 20; // alle anderen Teilstrecken: 40 € > 27,99 €
	});

	const result = await run(api);

	assert.equal(result.originalPrice.amount, 27.99);
	assert.equal(result.stats.total, 12);
	assert.equal(result.options.length, 1);

	const [option] = result.options;
	assert.equal(option.station.name, "Dortmund Hbf");
	assert.equal(option.total.toFixed(2), "22.98");
	assert.equal(option.savings.toFixed(2), "5.01");
	// Der falsche Zug (ICE 9999 für 1 €) darf nicht gewählt worden sein.
	assert.deepEqual(option.segments[0].legs.map((l) => l.name), ["ICE 101"]);
	assert.deepEqual(option.segments[1].legs.map((l) => l.name), ["IC 2040"]);
});

test("analyze findet auch drei Tickets, wenn das günstiger ist", async () => {
	const HANNOVER = "8000152";
	const DORTMUND = "8000080";
	const api = createApi((from, to) => {
		if (from === "8011160" && to === HANNOVER) return 8; // Berlin → Hannover
		if (from === HANNOVER && to === DORTMUND) return 5; // Hannover → Dortmund
		if (from === DORTMUND) return 6; // Dortmund → Köln
		return 20;
	});

	const result = await run(api);
	const [best, second] = result.options;

	// Drei Tickets: 8 + 5 + 6 = 19 € statt 27,99 €. Zwei Tickets über Dortmund: 26 €.
	assert.deepEqual(best.stations.map((station) => station.name), ["Hannover Hbf", "Dortmund Hbf"]);
	assert.equal(best.segments.length, 3);
	assert.equal(best.total.toFixed(2), "19.00");
	assert.equal(best.savings.toFixed(2), "8.99");
	assert.deepEqual(best.segments[1].legs.map((leg) => leg.name), ["ICE 101"]);
	assert.equal(second.station.name, "Dortmund Hbf");
	assert.equal(second.total.toFixed(2), "26.00");
	assert.ok(result.stats.combos >= 1 && result.stats.combos <= 4);
});

test("drei Tickets: keine Zusatzanfrage, wenn Anfangs- und Endstück schon zu teuer sind", async () => {
	const api = createApi(() => 20); // jedes Paar kostet schon 40 € > 27,99 €
	const result = await run(api);
	assert.equal(result.stats.combos, 0);
	assert.equal(result.options.length, 0);
});

test("cheapestPath: günstigster Weg durch alle bekannten Teil-Tickets", () => {
	// Knoten 0 = Start, 1…3 = Teilungsbahnhöfe, 4 = Ziel.
	const prices = { "0-4": 20, "0-1": 10, "1-4": 5, "0-2": 4, "2-3": 3, "3-4": 1 };
	const cost = (a, b) => prices[`${a}-${b}`] ?? Infinity;
	// 4 + 3 + 1 = 8 (drei Tickets) schlägt 10 + 5 = 15 (zwei Tickets) und 20 (durchgehend).
	assert.deepEqual(Core.cheapestPath(4, cost), { total: 8, nodes: [0, 2, 3, 4] });
	assert.equal(Core.cheapestPath(4, () => Infinity), null);
});

test("ein guter Fund spart Anfragen: zu teure erste Tickets brauchen kein zweites", async () => {
	const POTSDAM = "8012666";
	const api = createApi((from, to) => (from === POTSDAM || to === POTSDAM ? 5 : 12));
	const result = await run(api);

	// Potsdam: 5 + 5 = 10 €. Danach kostet jedes erste Ticket 12 € ≥ 10 €: Kein Ticket, das
	// nicht am Start beginnt, wird mehr angefragt – in welcher Reihenfolge auch immer gesucht wird.
	const searches = api.calls.filter((call) => call.type === "search");
	const found = searches.findIndex((call) => extIdOf(call.body.abfahrtsHalt) === POTSDAM);
	assert.ok(found > 0);
	assert.ok(searches.slice(found + 1).every((call) => extIdOf(call.body.abfahrtsHalt) === "8011160"));
	assert.ok(searches.length < 24);
	assert.equal(result.options[0].station.name, "Potsdam Hbf");
	assert.equal(result.options[0].total.toFixed(2), "10.00");
	assert.equal(result.stats.checked, 12);
});

test("drei Tickets auch dann, wenn das Ticket zum Ziel in Runde 1 gespart wurde", async () => {
	const BERLIN = "8011160";
	const MAGDEBURG = "8010224";
	const DORTMUND = "8000080";
	const api = createApi((from, to) => {
		if (from === BERLIN && to === MAGDEBURG) return 6;
		if (from === MAGDEBURG && to === DORTMUND) return 4;
		if (from === MAGDEBURG) return 18; // Magdeburg → Köln: zusammen 24 €
		if (from === BERLIN && to === DORTMUND) return 25; // allein schon über 24 €: kein zweites Ticket
		if (from === DORTMUND) return 3;
		return 30;
	});
	const result = await run(api);
	const [best] = result.options;

	// 6 + 4 + 3 = 13 €. Das Ticket Dortmund → Köln holt erst die zweite Phase.
	assert.deepEqual(best.stations.map((station) => station.name), ["Magdeburg Hbf", "Dortmund Hbf"]);
	assert.equal(best.total.toFixed(2), "13.00");
	// Ein Teilstück zwischen zwei Teilungsbahnhöfen (Magdeburg → Dortmund) war dafür nötig.
	assert.ok(result.stats.combos >= 1);
	assert.equal(result.stats.used, 3);
});

test("stats.proven: nichts Ungefragtes kann das Ergebnis noch verbessern", async () => {
	const result = await run(createApi(() => 20));
	assert.equal(result.options.length, 0);
	assert.equal(result.stats.proven, true);
});

test("Teilungspunkte: große Knoten und Grenzbahnhöfe werden erkannt", () => {
	assert.ok(Core.isMajorHub({ name: "Frankfurt(Main)Hbf" }));
	assert.ok(Core.isMajorHub({ name: "Köln Hbf" }));
	assert.ok(!Core.isMajorHub({ name: "Minden(Westf)" }));
	assert.ok(Core.isBorderStation({ name: "Basel Bad Bf" }));
	assert.ok(Core.isBorderStation({ name: "Salzburg Hbf" }));
	assert.ok(!Core.isBorderStation({ name: "Hannover Hbf" }));
});

test("analyze fragt mit BahnCard, Klasse, Alter und Deutschlandticket an", async () => {
	const api = createApi(() => 20);
	await run(api, { travelClass: 1, bahnCard: 25, age: 20, deutschlandTicket: true });

	for (const { body } of api.calls) {
		assert.equal(body.klasse, "KLASSE_1");
		assert.equal(body.deutschlandTicketVorhanden, true);
		assert.deepEqual(body.reisende, [
			{
				typ: "JUGENDLICHER",
				ermaessigungen: [{ art: "BAHNCARD25", klasse: "KLASSE_1" }],
				alter: ["20"],
				anzahl: 1,
			},
		]);
	}

	const search = api.calls.find((c) => c.type === "search").body;
	assert.equal(search.anfrageZeitpunkt, "2024-12-18T00:22:00");
	assert.equal(search.ankunftSuche, "ABFAHRT");
	assert.equal(search.schnelleVerbindungen, false);
});

test("Teilstrecken ohne Preis werden gezählt, aber nicht angeboten", async () => {
	const api = createApi(() => null);
	const result = await run(api);
	assert.equal(result.options.length, 0);
	assert.equal(result.stats.noPrice, 12);
});

test("einzelne Fehler brechen die Suche nicht ab", async () => {
	const failure = Object.assign(new Error("500"), { status: 500 });
	const api = createApi((from, to) => (to === "8012666" ? failure : 5));
	const result = await run(api);
	assert.equal(result.stats.failed, 1);
	assert.equal(result.options.length, 11);
});

for (const status of [403, 429, 452]) {
	test(`bei einer Sperre (${status}) stoppt die Suche sofort`, async () => {
		const blocked = Object.assign(new Error(`Fehler ${status}`), { status });
		const api = createApi(() => blocked);
		const result = await run(api);
		assert.ok(result.stopped instanceof Core.BlockedError);
		assert.equal(api.calls.filter((c) => c.type === "search").length, 1);
	});
}

test("eine Sperre mittendrin behält die schon gefundenen Aufteilungen", async () => {
	const blocked = Object.assign(new Error("Fehler 403"), { status: 403 });
	let searches = 0;
	const api = createApi(() => (++searches > 4 ? blocked : 5));
	const result = await run(api);
	assert.ok(result.stopped instanceof Core.BlockedError);
	assert.equal(result.options.length, 2);
	assert.equal(result.stats.checked, 2);
});

test("drei Fehler hintereinander stoppen die Suche", async () => {
	const failure = Object.assign(new Error("Fehler 500"), { status: 500 });
	const api = createApi(() => failure);
	const result = await run(api);
	assert.ok(result.stopped instanceof Core.BlockedError);
	assert.equal(result.stats.failed, 3);
	assert.equal(api.calls.filter((c) => c.type === "search").length, 3);
});

test("Abbrechen beendet die Suche und behält das Teilergebnis", async () => {
	const controller = new AbortController();
	let searches = 0;
	const api = createApi(() => {
		if (++searches === 2) controller.abort();
		return 5;
	});
	const result = await run(api, OPTS, { signal: controller.signal });
	assert.ok(result.stopped instanceof Core.CancelledError);
	assert.equal(result.options.length, 1);
});

test("ohne passenden Zug in den Treffern gilt kein Bahnhof als geprüft", async () => {
	const api = createApi(() => 5);
	const search = api.search;
	// bahn.de benennt den Zug anders als erwartet: nichts darf als Treffer zählen.
	api.search = async (body) => {
		const response = await search(body);
		for (const v of response.verbindungen) {
			for (const a of v.verbindungsAbschnitte) a.verkehrsmittel = { ...a.verkehrsmittel, name: "Zug" };
		}
		return response;
	};
	const result = await run(api);
	assert.equal(result.options.length, 0);
	assert.equal(result.stats.checked, 0);
	assert.equal(result.stats.notFound, 12);
});

test("zweite echte Antwort: Fußweg entfällt, Bahnhofswechsel wird erkannt", () => {
	const response = JSON.parse(
		fs.readFileSync(path.join(__dirname, "fixtures/dbweb-journey.json"), "utf8")
	);
	const journey = Core.normalizeJourney(response.verbindungen[0]);
	assert.deepEqual(journey.legs.map((leg) => leg.name), ["S 12", "ICE 523"]);
	assert.deepEqual(journey.legs.map((leg) => leg.product), ["SBAHN", "ICE"]);
	assert.equal(journey.price, 31.49);

	const [transfer] = Core.extractSplitPoints(journey);
	assert.equal(transfer.station.name, "Köln Messe/Deutz");
	assert.equal(transfer.departure, "2025-04-11T05:20:00");
	assert.equal(transfer.secondOrigin.extId, journey.legs[1].from.extId);

	// Mit Deutschlandticket ist die S-Bahn frei, der ICE nicht.
	assert.equal(Core.isLegCoveredByDeutschlandTicket(journey.legs[0]), true);
	assert.equal(Core.isLegCoveredByDeutschlandTicket(journey.legs[1]), false);
});

test("Deutschlandticket: Regionalverkehr kostet nichts, Fernverkehr schon", () => {
	const leg = (name, product, from, to) => ({
		name,
		product,
		category: name.split(" ")[0],
		from: { name: from },
		to: { name: to },
	});
	const withTicket = { ...OPTS, deutschlandTicket: true };

	const regional = { legs: [leg("RE 1", "REGIONAL", "Köln Hbf", "Aachen Hbf")], price: 19 };
	assert.deepEqual(Core.effectivePrice(regional, withTicket), {
		amount: 0,
		coveredByDeutschlandTicket: true,
	});
	assert.equal(Core.effectivePrice(regional, OPTS).amount, 19);

	const ice = { legs: [leg("ICE 101", "ICE", "Berlin Hbf", "Dortmund Hbf")], price: 30 };
	assert.equal(Core.effectivePrice(ice, withTicket).amount, 30);

	// Freigegebene IC-Strecke Stuttgart – Konstanz
	const gaeubahn = { legs: [leg("IC 181", "EC_IC", "Stuttgart Hbf", "Singen(Hohentwiel)")], price: 30 };
	assert.equal(Core.effectivePrice(gaeubahn, withTicket).amount, 0);

	// "BER" darf nicht jeden Bahnhof mit "ber" im Namen treffen.
	const wittenberge = { legs: [leg("IC 2070", "EC_IC", "Berlin Hbf", "Wittenberge")], price: 25 };
	assert.equal(Core.effectivePrice(wittenberge, withTicket).amount, 25);

	const unknown = { legs: [leg("Zug 1", "", "Köln Hbf", "Aachen Hbf")], price: 12 };
	assert.equal(Core.effectivePrice(unknown, withTicket).amount, 12);

	const flix = { legs: [leg("FLX 20", "IR", "Köln Hbf", "Aachen Hbf")], price: 10 };
	assert.equal(Core.effectivePrice(flix, withTicket).amount, 10);
});

test("Deutschlandticket: freigegebener ICE bleibt in der 1. Klasse kostenpflichtig", async () => {
	const halt = (extId, name, times) => ({ id: `A=1@O=${name}@L=${extId}@`, extId, name, ...times });
	const departure = "2026-12-10T09:00:00";
	const arrival = "2026-12-10T10:00:00";
	const trip = {
		verbindungsAbschnitte: [{
			verkehrsmittel: { typ: "PUBLICTRANSPORT", name: "ICE 1712", produktGattung: "ICE", kategorie: "ICE" },
			abfahrtsZeitpunkt: departure,
			ankunftsZeitpunkt: arrival,
			halte: [
				halt("8010304", "Rostock Hbf", { abfahrtsZeitpunkt: departure }),
				halt("8010338", "Stralsund Hbf", { ankunftsZeitpunkt: arrival }),
			],
		}],
	};
	const fare = { ...trip, angebotsPreis: { betrag: 49.9, waehrung: "EUR" } };
	const analyze = (travelClass, verbindung = fare) => Core.analyze({
		verbindung,
		opts: { ...OPTS, travelClass, deutschlandTicket: true },
		api: {},
	});
	assert.deepEqual((await analyze(2)).originalPrice, { amount: 0, coveredByDeutschlandTicket: true });
	assert.deepEqual((await analyze(1)).originalPrice, { amount: 49.9, coveredByDeutschlandTicket: false });
	assert.deepEqual((await analyze(1, trip)).originalPrice, { amount: null, coveredByDeutschlandTicket: false });
});

test("bookingUrl führt zur bahn.de-Suche der Teilstrecke", () => {
	const journey = Core.normalizeJourney(sliceVerbindung("8000080", "8000207", 9.99));
	const url = Core.bookingUrl(journey, { ...OPTS, bahnCard: 50 });

	assert.ok(url.startsWith("https://www.bahn.de/buchung/fahrplan/suche#sts=true"));
	assert.ok(url.includes("so=Dortmund%20Hbf"));
	assert.ok(url.includes("zo=K%C3%B6ln%20Hbf"));
	assert.ok(url.includes("soei=8000080"));
	assert.ok(url.includes("zoei=8000207"));
	assert.ok(url.includes("hd=2024-12-18T05:36:00"));
	assert.ok(url.includes("r=13:23:KLASSE_2:1"));
});

const SEARCH_URL =
	"https://www.bahn.de/buchung/fahrplan/suche#sts=true&so=Berlin%20Hbf&zo=M%C3%BCnchen%20Hbf&kl=1&r=13:17:KLASSE_1:1" +
	"&soid=A%3D1%40L%3D8011160%40&zoid=A%3D1%40L%3D8000261%40&sot=ST&zot=ST&hd=2026-12-15T08:00:00&hza=D&hz=%5B%5D" +
	"&ar=false&s=true&d=false&vm=00,01&fm=false&bp=false&dlt=false&dltv=true";

test("parseSearchFromUrl erkennt die Suche auf der Ergebnisseite", () => {
	assert.deepEqual(Core.parseSearchFromUrl(SEARCH_URL), {
		from: { id: "A=1@L=8011160@", name: "Berlin Hbf" },
		to: { id: "A=1@L=8000261@", name: "München Hbf" },
		when: "2026-12-15T08:00:00",
		arrivalSearch: false,
		fast: true,
		opts: { travelClass: 1, bahnCard: 25, deutschlandTicket: true },
	});

	const plain = Core.parseSearchFromUrl(
		SEARCH_URL.replace("r=13:17:KLASSE_1:1", "r=13:16:KLASSENLOS:1").replace("kl=1", "kl=2").replace("hza=D", "hza=A")
	);
	assert.equal(plain.opts.bahnCard, null);
	assert.equal(plain.opts.travelClass, 2);
	assert.equal(plain.arrivalSearch, true);
});

test("parseSearchFromUrl: andere Seiten und unvollständige Suchen ergeben nichts", () => {
	assert.equal(Core.parseSearchFromUrl("https://www.bahn.de/"), null);
	assert.equal(Core.parseSearchFromUrl("https://www.bahn.de/buchung/fahrplan/suche"), null);
	assert.equal(Core.parseSearchFromUrl(SEARCH_URL.replace("/buchung/fahrplan/suche", "/angebot")), null);
	assert.equal(Core.parseSearchFromUrl(SEARCH_URL.replace(/&zoid=[^&]+/, "")), null);
	assert.equal(Core.parseSearchFromUrl("kein link"), null);
});

test("buildListBody stellt die Listenanfrage wie bahn.de", () => {
	const search = Core.parseSearchFromUrl(SEARCH_URL);
	const body = Core.buildListBody(search, { ...search.opts, age: null });
	assert.equal(body.abfahrtsHalt, "A=1@L=8011160@");
	assert.equal(body.ankunftsHalt, "A=1@L=8000261@");
	assert.equal(body.anfrageZeitpunkt, "2026-12-15T08:00:00");
	assert.equal(body.ankunftSuche, "ABFAHRT");
	assert.equal(body.schnelleVerbindungen, true);
	assert.equal(body.klasse, "KLASSE_1");
	assert.equal(body.deutschlandTicketVorhanden, true);
	assert.deepEqual(body.reisende[0].ermaessigungen, [{ art: "BAHNCARD25", klasse: "KLASSE_1" }]);
});

test("analyze prüft eine Verbindung aus der Liste ohne Link und ohne Zusatzanfragen", async () => {
	const api = createApi((from, to) => (to === "8000080" ? 12.99 : from === "8000080" ? 9.99 : 20));
	api.getVerbindung = async () => assert.fail("darf ohne Link nicht aufgerufen werden");
	const result = await Core.analyze({ verbindung, opts: OPTS, api, sleep: async () => {} });

	assert.equal(api.calls.filter((c) => c.type === "recon").length, 0);
	assert.equal(result.originalPrice.amount, 27.99);
	assert.equal(result.options.length, 1);
	assert.equal(result.options[0].station.name, "Dortmund Hbf");
});

test("lange Verbindungen: Obergrenze für geprüfte Bahnhöfe, Umstieg bleibt dabei", async () => {
	const api = createApi(() => 20);
	const result = await run(api, OPTS, { maxSplitPoints: 5 });

	assert.equal(result.stats.total, 5);
	assert.equal(result.stats.skipped, 7);
	assert.equal(api.calls.filter((c) => c.type === "search").length, 10);

	const journey = Core.normalizeJourney(verbindung);
	const limited = Core.limitSplitPoints(Core.extractSplitPoints(journey), 5);
	assert.ok(limited.some((p) => p.station.name === "Dortmund Hbf"));
	assert.equal(Core.limitSplitPoints(Core.extractSplitPoints(journey), 50).length, 12);
});

test("heutiges bahn.de-Format: Zeiten stehen unter abfahrt.sollzeit / ankunft.sollzeit", () => {
	// Aufbau wie am 01.12.2026 live von bahn.de geliefert (gekürzt).
	const halt = (extId, name, an, ab) => ({
		id: `A=1@O=${name}@L=${extId}@`, extId, name,
		...(an && { ankunft: { sollzeit: an } }),
		...(ab && { abfahrt: { sollzeit: ab } }),
	});
	const live = {
		verbindungsAbschnitte: [
			{
				abfahrt: { sollzeit: "2026-12-15T08:36:00" },
				ankunft: { sollzeit: "2026-12-15T11:22:00" },
				verkehrsmittel: { typ: "PUBLICTRANSPORT", name: "ICE 1005", produktGattung: "ICE", kategorie: "ICE" },
				halte: [
					halt("8098160", "Berlin Hbf", null, "2026-12-15T08:36:00"),
					halt("8011113", "Berlin Südkreuz", "2026-12-15T08:40:00", "2026-12-15T08:42:00"),
					halt("8000284", "Nürnberg Hbf", "2026-12-15T11:22:00", null),
				],
			},
			{
				abfahrt: { sollzeit: "2026-12-15T11:29:00" },
				ankunft: { sollzeit: "2026-12-15T12:41:00" },
				verkehrsmittel: { typ: "PUBLICTRANSPORT", name: "ICE 583", produktGattung: "ICE", kategorie: "ICE" },
				halte: [
					halt("8000284", "Nürnberg Hbf", null, "2026-12-15T11:29:00"),
					halt("8000261", "München Hbf", "2026-12-15T12:41:00", null),
				],
			},
		],
		angebotsPreis: { betrag: 109.99, waehrung: "EUR", mwst: [] },
		hasTeilpreis: false,
	};

	const journey = Core.normalizeJourney(live);
	assert.equal(journey.legs[0].departure, "2026-12-15T08:36:00");
	assert.equal(journey.legs[1].arrival, "2026-12-15T12:41:00");
	assert.equal(journey.price, 109.99);

	const points = Core.extractSplitPoints(journey);
	assert.deepEqual(points.map((p) => p.station.name), ["Berlin Südkreuz", "Nürnberg Hbf"]);
	assert.equal(points[0].arrival, "2026-12-15T08:40:00");
	assert.equal(points[0].departure, "2026-12-15T08:42:00");
	assert.equal(points[1].departure, "2026-12-15T11:29:00");
});

test("ist die erste Teilstrecke allein schon zu teuer, entfällt die zweite Anfrage", async () => {
	const api = createApi(() => 30); // 30 € > 27,99 € Originalpreis
	const result = await run(api);
	assert.equal(api.calls.filter((c) => c.type === "search").length, 12);
	assert.equal(result.stats.checked, 12);
	assert.equal(result.options.length, 0);
});

test("hat die erste Teilstrecke keinen Preis, entfällt die zweite Anfrage", async () => {
	const api = createApi(() => null);
	await run(api);
	assert.equal(api.calls.filter((c) => c.type === "search").length, 12);
});

test("Schnellprüfung wählt die aussichtsreichsten Bahnhöfe in Streckenreihenfolge", () => {
	const journey = Core.normalizeJourney(verbindung);
	const all = Core.extractSplitPoints(journey);
	const top = Core.limitSplitPoints(all, 3, journey);

	assert.equal(top.length, 3);
	// Der Umsteigebahnhof ist immer dabei.
	assert.ok(top.some((p) => p.station.name === "Dortmund Hbf"));
	// Reihenfolge wie auf der Strecke.
	const order = top.map((p) => all.indexOf(p));
	assert.deepEqual(order, [...order].sort((a, b) => a - b));
	// Reine Einstiegshalte am Stadtrand (kurzer Halt, kein Hbf, Streckenanfang) fallen raus.
	assert.ok(!top.some((p) => p.station.name === "Berlin-Wannsee"));
});

test("parseBestPrices: Zeitfenster des Tages mit Preis je Verbindung", () => {
	// Aufbau wie am 02.12.2026 live von bahn.de geliefert (gekürzt).
	const fahrt = (zug, ab, an) => ({
		verbindungsAbschnitte: [
			{
				abfahrt: { sollzeit: ab },
				ankunft: { sollzeit: an },
				verkehrsmittel: { typ: "PUBLICTRANSPORT", name: zug, produktGattung: "ICE" },
				halte: [
					{ id: "A=1@L=8098160@", extId: "8098160", name: "Berlin Hbf", abfahrt: { sollzeit: ab } },
					{ id: "A=1@L=8000261@", extId: "8000261", name: "München Hbf", ankunft: { sollzeit: an } },
				],
			},
		],
	});
	const response = {
		intervalle: [
			{
				bis: "2026-12-15T07:00:00",
				preis: { betrag: 72.99 },
				verbindungen: [
					{ abPreis: { betrag: 72.99 }, teilpreis: false, verbindung: fahrt("ICE 1501", "2026-12-15T05:36:00", "2026-12-15T09:31:00") },
					{ abPreis: { betrag: 90 }, teilpreis: true, verbindung: fahrt("ICE 501", "2026-12-15T06:05:00", "2026-12-15T10:20:00") },
				],
			},
			{ ab: "2026-12-15T07:00:00", bis: "2026-12-15T10:00:00", verbindungen: [] },
			{
				ab: "2026-12-15T10:00:00",
				verbindungen: [
					{ abPreis: { betrag: 68.99 }, verbindung: fahrt("ICE 1007", "2026-12-15T10:36:00", "2026-12-15T14:37:00") },
				],
			},
		],
	};

	const slots = Core.parseBestPrices(response);
	assert.equal(slots.length, 2); // das leere Zeitfenster entfällt
	assert.deepEqual([slots[0].from, slots[0].to], [null, "2026-12-15T07:00:00"]);
	assert.deepEqual([slots[1].from, slots[1].to], ["2026-12-15T10:00:00", null]);

	const [first, partial] = slots[0].verbindungen.map(Core.normalizeJourney);
	assert.equal(first.price, 72.99);
	assert.equal(first.legs[0].name, "ICE 1501");
	assert.equal(partial.price, null); // Teilpreis taugt nicht zum Vergleich
	assert.equal(Core.normalizeJourney(slots[1].verbindungen[0]).price, 68.99);

	assert.deepEqual(Core.parseBestPrices({}), []);
	assert.deepEqual(Core.parseBestPrices(null), []);
});

test("Tagesabfrage: eine Anfrage je Teilstrecke genügt, die Einzelsuche entfällt", async () => {
	const api = createApi((from, to) => (to === "8000080" ? 12.99 : from === "8000080" ? 9.99 : 20));
	const dayCalls = [];
	api.searchDay = async (body) => {
		dayCalls.push(body);
		const from = extIdOf(body.abfahrtsHalt);
		const to = extIdOf(body.ankunftsHalt);
		const price = to === "8000080" ? 12.99 : from === "8000080" ? 9.99 : 20;
		return { verbindungen: [sliceVerbindung(from, to, price)] };
	};

	const result = await run(api);
	assert.equal(api.calls.filter((c) => c.type === "search").length, 0);
	assert.equal(dayCalls.length, 24);
	assert.equal(result.options.length, 1);
	assert.equal(result.options[0].station.name, "Dortmund Hbf");
});

test("Tagesabfrage ohne den gesuchten Zug oder mit Fehler: gezielte Einzelsuche als Ersatz", async () => {
	const api = createApi(() => 5);
	let dayCalls = 0;
	api.searchDay = async () => {
		if (dayCalls++ % 2 === 0) return { verbindungen: [] };
		throw Object.assign(new Error("Fehler 500"), { status: 500 });
	};
	const result = await run(api);
	assert.equal(result.options.length, 12);
	assert.equal(api.calls.filter((c) => c.type === "search").length, 24);
});

test("lehnt bahn.de die Tagesabfrage ab, stoppt die Suche sofort", async () => {
	const api = createApi(() => 5);
	api.searchDay = async () => {
		throw Object.assign(new Error("Fehler 403"), { status: 403 });
	};
	const result = await run(api);
	assert.ok(result.stopped instanceof Core.BlockedError);
	assert.equal(api.calls.filter((c) => c.type === "search").length, 0);
});

test("buildShareBody: Link-Anfrage für genau diese Fahrt, mit deutscher Zeitzone", () => {
	const journey = Core.normalizeJourney(verbindung);
	assert.deepEqual(Core.buildShareBody(journey), {
		startOrt: "Berlin Hbf",
		zielOrt: "Köln Hbf",
		hinfahrtDatum: "2024-12-18T00:22:00+01:00",
		hinfahrtRecon: verbindung.ctxRecon,
	});
	assert.equal(Core.buildShareBody({ ...journey, recon: null }), null);

	assert.equal(Core.withBerlinOffset("2026-07-01T08:00:00"), "2026-07-01T08:00:00+02:00");
	assert.equal(Core.withBerlinOffset("2026-12-15T05:36:00"), "2026-12-15T05:36:00+01:00");
	assert.equal(Core.withBerlinOffset("2026-12-15T05:36:00+01:00"), "2026-12-15T05:36:00+01:00");
});

test("slimVerbindung: gemerkte Verbindungen verhalten sich wie die Originale", () => {
	for (const file of ["dbweb-refresh-journey.json", "dbweb-journey.json"]) {
		const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", file), "utf8")).verbindungen[0];
		const slim = Core.slimVerbindung(raw);
		// Übersteht auch das Speichern als Text.
		const restored = JSON.parse(JSON.stringify(slim));
		assert.deepEqual(Core.normalizeJourney(restored), Core.normalizeJourney(raw));
		assert.ok(JSON.stringify(slim).length < JSON.stringify(raw).length / 2);
	}

	// heutiges Format mit sollzeit
	const live = {
		ctxRecon: "abc",
		angebotsPreis: { betrag: 30.99, waehrung: "EUR", mwst: [] },
		verbindungsAbschnitte: [
			{
				abfahrt: { sollzeit: "2026-12-15T05:36:00" },
				ankunft: { sollzeit: "2026-12-15T07:12:00" },
				verkehrsmittel: { typ: "PUBLICTRANSPORT", name: "ICE 1501", produktGattung: "ICE", kategorie: "ICE" },
				halte: [
					{ id: "A=1@L=8098160@", extId: "8098160", name: "Berlin Hbf", abfahrt: { sollzeit: "2026-12-15T05:36:00" } },
					{ id: "A=1@L=8010101@", extId: "8010101", name: "Erfurt Hbf", ankunft: { sollzeit: "2026-12-15T07:12:00" } },
				],
			},
		],
	};
	assert.deepEqual(Core.normalizeJourney(Core.slimVerbindung(live)), Core.normalizeJourney(live));
});

test("typicalDelay: Zug in der Verspätungstabelle finden, Text dazu bilden", () => {
	const table = { trains: { ICE1005: [7, 71], RE1: [1, 93] } };
	assert.deepEqual(Core.typicalDelay(table, "ICE 1005"), { mean: 7, onTime: 71 });
	assert.deepEqual(Core.typicalDelay(table, "ice  1005"), { mean: 7, onTime: 71 });
	assert.equal(Core.typicalDelay(table, "ICE 9999"), null);
	assert.equal(Core.typicalDelay(null, "ICE 1005"), null);
	assert.equal(Core.typicalDelay(table, undefined), null);

	assert.equal(Core.delayLabel({ mean: 7, onTime: 71 }), "⌀ +7 Min Verspätung");
	assert.equal(Core.delayLabel({ mean: 1, onTime: 93 }), "meist pünktlich");
});

// ------------------------------------------- Antworten, die bahn.de selbst geladen hat

test("requestKey: Anfrage der Seite und Anfrage des Addons gelten als dieselbe Suche", () => {
	const search = Core.parseSearchFromUrl(
		"https://www.bahn.de/buchung/fahrplan/suche#so=Berlin%20Hbf&zo=M%C3%BCnchen%20Hbf&kl=2" +
			"&r=13:16:KLASSE_2:1&soid=A%3D1%40L%3D8011160%40&zoid=A%3D1%40L%3D8000261%40" +
			"&hd=2026-12-15T08:00:00&hza=D&dltv=false"
	);
	const ours = Core.buildListBody(search, search.opts);
	// So schickt bahn.de sie selbst (aufgezeichnet im Dezember 2026): andere Feldreihenfolge,
	// Bahnhof mit Namen, Ermäßigung "keine" mit Klasse, Uhrzeit später am selben Tag.
	const page = {
		abfahrtsHalt: "A=1@O=Berlin Hbf@L=8011160@",
		anfrageZeitpunkt: "2026-12-15T10:30:00",
		ankunftsHalt: "A=1@O=München Hbf@L=8000261@",
		ankunftSuche: "ABFAHRT",
		klasse: "KLASSE_2",
		produktgattungen: ["ICE", "EC_IC", "IR", "REGIONAL", "SBAHN", "BUS", "SCHIFF", "UBAHN", "TRAM", "ANRUFPFLICHTIG"],
		reisende: [{ typ: "ERWACHSENER", ermaessigungen: [{ art: "KEINE_ERMAESSIGUNG", klasse: "KLASSE_2" }], alter: [], anzahl: 1 }],
		schnelleVerbindungen: true,
		sitzplatzOnly: false,
		bikeCarriage: false,
		reservierungsKontingenteVorhanden: false,
		nurDeutschlandTicketVerbindungen: false,
		deutschlandTicketVorhanden: false,
	};
	assert.equal(Core.requestKey(page), Core.requestKey(ours));
	// Mit Uhrzeit (Ergebnisliste) ist es eine andere Anfrage.
	assert.notEqual(Core.requestKey(page, { withTime: true }), Core.requestKey(ours, { withTime: true }));
	assert.equal(
		Core.requestKey({ ...page, anfrageZeitpunkt: "2026-12-15T08:00:00" }, { withTime: true }),
		Core.requestKey(ours, { withTime: true })
	);
});

test("requestKey: andere Ermäßigung, Klasse, Tag oder Strecke sind eine andere Suche", () => {
	const base = Core.buildListBody(
		{
			from: { id: "A=1@L=8011160@" },
			to: { id: "A=1@L=8000261@" },
			when: "2026-12-15T08:00:00",
			arrivalSearch: false,
		},
		{ travelClass: 2, bahnCard: null, age: null, deutschlandTicket: false }
	);
	const key = Core.requestKey(base);
	const bc = Core.buildListBody(
		{ from: { id: "A=1@L=8011160@" }, to: { id: "A=1@L=8000261@" }, when: "2026-12-15T08:00:00" },
		{ travelClass: 2, bahnCard: 25, age: null, deutschlandTicket: false }
	);
	assert.notEqual(Core.requestKey(bc), key);
	assert.notEqual(Core.requestKey({ ...base, klasse: "KLASSE_1" }), key);
	assert.notEqual(Core.requestKey({ ...base, anfrageZeitpunkt: "2026-12-16T08:00:00" }), key);
	assert.notEqual(Core.requestKey({ ...base, ankunftsHalt: "A=1@L=8000105@" }), key);
	assert.notEqual(Core.requestKey({ ...base, produktgattungen: ["REGIONAL", "SBAHN"] }), key);
	assert.notEqual(Core.requestKey({ ...base, deutschlandTicketVorhanden: true }), key);
});

test("requestKey: live mitgelesene Anfrage von bahn.de passt zur Adresse derselben Seite", () => {
	// Adresse und Anfrage so aufgezeichnet am 02.12.2026 (Ergebnisliste, "Nächster Tag").
	const search = Core.parseSearchFromUrl(
		"https://www.bahn.de/buchung/fahrplan/suche#sts=true&so=Berlin%20Hbf&zo=M%C3%BCnchen%20Hbf&kl=2" +
			"&r=13:16:KLASSE_2:1&soid=A%3D1%40O%3DBerlin%20Hbf%40L%3D8011160%40" +
			"&zoid=A%3D1%40O%3DM%C3%BCnchen%20Hbf%40L%3D8000261%40&sot=ST&zot=ST&hd=2026-12-16T08:00:00" +
			"&hza=D&hz=%5B%5D&ar=false&s=false&d=false&vm=00,01,02,03,04,05,06,07,08,09&fm=false&bp=false" +
			"&dlt=false&nfv=false&dltv=false"
	);
	const page = {
		abfahrtsHalt: "A=1@O=Berlin Hbf@L=8011160@",
		anfrageZeitpunkt: "2026-12-16T08:00:00",
		ankunftSuche: "ABFAHRT",
		ankunftsHalt: "A=1@O=München Hbf@L=8000261@",
		autonomeReservierungOnly: false,
		bikeCarriage: false,
		deutschlandTicketVorhanden: false,
		klasse: "KLASSE_2",
		nurDeutschlandTicketVerbindungen: false,
		nurFahrbareVerbindungen: false,
		produktgattungen: ["ICE", "EC_IC", "IR", "REGIONAL", "SBAHN", "BUS", "SCHIFF", "UBAHN", "TRAM", "ANRUFPFLICHTIG"],
		reisende: [{ alter: [], anzahl: 1, ermaessigungen: [{ art: "KEINE_ERMAESSIGUNG", klasse: "KLASSE_2" }], typ: "ERWACHSENER" }],
		reservierungsKontingenteVorhanden: false,
		schnelleVerbindungen: false,
	};
	assert.equal(search.fast, false);
	const ours = Core.buildListBody(search, search.opts);
	assert.equal(Core.requestKey(page, { withTime: true }), Core.requestKey(ours, { withTime: true }));
	assert.equal(Core.requestKey(page), Core.requestKey(ours));
});

test("listTimes: Abfahrt und Ankunft wie in der bahn.de-Liste, Fußwege eingeschlossen", () => {
	assert.deepEqual(Core.listTimes(verbindung), { key: "00:22-06:47", day: "2024-12-18" });
	assert.deepEqual(
		Core.listTimes({
			verbindungsAbschnitte: [
				{ abfahrt: { sollzeit: "2026-12-17T08:20:00" }, ankunft: { sollzeit: "2026-12-17T08:29:00" } },
				{ abfahrt: { sollzeit: "2026-12-17T08:29:00" }, ankunft: { sollzeit: "2026-12-17T13:03:00" } },
			],
		}),
		{ key: "08:20-13:03", day: "2026-12-17" }
	);
	assert.equal(Core.listTimes({}), null);
});

test("findListTrip: erkennt die Zeile an Zeiten, Tag und Zügen – im Zweifel gar nicht", () => {
	const trip = (from, to, names, day = "2026-12-17") => ({
		verbindungsAbschnitte: names.map((name, index) => ({
			abfahrtsZeitpunkt: `${day}T${index === 0 ? from : "10:00"}:00`,
			ankunftsZeitpunkt: `${day}T${index === names.length - 1 ? to : "10:00"}:00`,
			verkehrsmittel: { typ: "PUBLICTRANSPORT", name },
			halte: [{ id: "a" }, { id: "b" }],
		})),
	});
	const ice = trip("08:29", "13:03", ["ICE 505"]);
	const other = trip("08:36", "12:41", ["ICE 1005", "ICE 583"]);
	const nextDay = trip("08:29", "13:03", ["ICE 505"], "2026-12-18");
	const trips = [
		{ raw: ice, at: 1 },
		{ raw: other, at: 1 },
		{ raw: nextDay, at: 2 },
	];
	const days = ["2026-12-17", "2026-12-18"];

	assert.equal(Core.findListTrip(trips, { key: "08:29-13:03", trains: ["ICE 505"], days }), ice);
	assert.equal(Core.findListTrip(trips, { key: "08:29-13:03", trains: ["ICE 505"], days: ["2026-12-18"] }), nextDay);
	assert.equal(Core.findListTrip(trips, { key: "08:36-12:41", trains: ["ICE 1005", "ICE 583"], days }), other);
	assert.equal(Core.findListTrip(trips, { key: "09:00-13:00", trains: [], days }), null);
	assert.equal(Core.findListTrip(trips, { key: "08:29-13:03", trains: [], days: ["2026-12-20"] }), null);

	// Zwei verschiedene Fahrten mit denselben Zeiten und ohne lesbare Zugnamen: lieber nichts.
	const twin = trip("08:29", "13:03", ["IC 2001"]);
	assert.equal(Core.findListTrip([...trips, { raw: twin, at: 3 }], { key: "08:29-13:03", trains: [], days }), null);
	// Mit Zugnamen ist es wieder eindeutig.
	assert.equal(Core.findListTrip([...trips, { raw: twin, at: 3 }], { key: "08:29-13:03", trains: ["IC 2001"], days }), twin);

	// Dieselbe Fahrt doppelt mitgelesen: die neueste Antwort gilt.
	const fresh = trip("08:29", "13:03", ["ICE 505"]);
	assert.equal(Core.findListTrip([...trips, { raw: fresh, at: 9 }], { key: "08:29-13:03", trains: ["ICE 505"], days }), fresh);
});

test("findListTrip: Regionalzüge stehen in der Liste mit Linie, in den Daten mit Nummer", () => {
	// So liefert bahn.de einen metronom: name ist die Zugnummer, die Liste zeigt "RB31".
	const metronom = { typ: "PUBLICTRANSPORT", name: "81607", nummer: "81607", mittelText: "RB31", langText: "RB31 (81607)" };
	const section = (mittel, from, to, halte = [{ id: "a" }, { id: "b" }]) => ({
		abfahrtsZeitpunkt: `2026-12-17T${from}:00`,
		ankunftsZeitpunkt: `2026-12-17T${to}:00`,
		verkehrsmittel: mittel,
		...(halte && { halte }),
	});
	const trip = (halte) => ({
		verbindungsAbschnitte: [
			section(metronom, "05:34", "06:20", halte),
			section({ typ: "WALK" }, "06:20", "06:25", null),
			section({ typ: "PUBLICTRANSPORT", name: "ICE 103", mittelText: "ICE 103" }, "06:25", "12:03", halte),
		],
	});
	// Eine andere Fahrt zur selben Zeit, damit die Züge entscheiden müssen.
	const other = {
		verbindungsAbschnitte: [section({ typ: "PUBLICTRANSPORT", name: "IC 2001", mittelText: "IC 2001" }, "05:34", "12:03")],
	};
	const full = trip();
	const bare = trip(null); // dieselbe Fahrt aus einer Antwort ohne Halte
	const row = { key: "05:34-12:03", trains: ["RB31", "ICE 103"], days: ["2026-12-17"] };

	assert.equal(Core.findListTrip([{ raw: full, at: 1 }, { raw: other, at: 1 }], row), full);
	// Beide Fassungen derselben Fahrt sind kein Zweifelsfall; die mit Halten gewinnt, auch wenn älter.
	assert.equal(Core.findListTrip([{ raw: full, at: 1 }, { raw: bare, at: 5 }, { raw: other, at: 1 }], row), full);
});

test("cheaperDepartures: günstigere Abfahrten am selben Tag, ohne Anfrage", () => {
	const trip = (from, to, price, start = "8011160", end = "8000261") => ({
		verbindungsAbschnitte: [{
			verkehrsmittel: { typ: "PUBLICTRANSPORT", name: "ICE 1" },
			abfahrtsZeitpunkt: from, ankunftsZeitpunkt: to,
			halte: [
				{ extId: start, name: "A", abfahrtsZeitpunkt: from },
				{ extId: end, name: "B", ankunftsZeitpunkt: to },
			],
		}],
		...(price !== null && { angebotsPreis: { betrag: price } }),
	});
	const own = trip("2026-12-15T12:00:00", "2026-12-15T16:57:00", 109.9);
	const trips = [
		{ raw: own, at: 1 },
		{ raw: trip("2026-12-15T10:00:00", "2026-12-15T14:30:00", 79.9), at: 1 },
		{ raw: trip("2026-12-15T10:00:00", "2026-12-15T14:30:00", 59.9), at: 2 }, // neuerer Preis zählt
		{ raw: trip("2026-12-15T08:00:00", "2026-12-15T12:30:00", 86.0), at: 1 }, // nur 3,98 € weniger
		{ raw: trip("2026-12-15T14:00:00", "2026-12-15T18:30:00", 69.9), at: 1 },
		{ raw: trip("2026-12-15T16:00:00", "2026-12-15T20:30:00", 75.0), at: 1 }, // dritte: über dem Limit
		{ raw: trip("2026-12-16T10:00:00", "2026-12-16T14:30:00", 19.9), at: 1 }, // anderer Tag
		{ raw: trip("2026-12-15T11:00:00", "2026-12-15T15:30:00", 19.9, "8010205"), at: 1 }, // anderer Start
		{ raw: trip("2026-12-15T13:00:00", "2026-12-15T17:30:00", null), at: 1 }, // ohne Preis
	];
	const found = Core.cheaperDepartures(trips, Core.normalizeJourney(own), 89.98);
	assert.deepEqual(found.map((item) => [item.key, item.price]), [["10:00-14:30", 59.9], ["14:00-18:30", 69.9]]);
	assert.ok(Math.abs(found[0].gain - 30.08) < 0.001);
	assert.deepEqual(Core.cheaperDepartures(trips, Core.normalizeJourney(own), 62), []);
});

test("stopGain: kleine mögliche Verbesserungen sind keine Anfrage mehr wert", async () => {
	const DORTMUND = "8000080";
	const prices = (from, to) => (to === DORTMUND ? 12.99 : from === DORTMUND ? 9.99 : 13.5);
	const plain = createApi(prices);
	const eager = createApi(prices);
	const a = await run(plain);
	const b = await run(eager, OPTS, { stopGain: 5 });
	// Dasselbe Ergebnis, aber mit Schwelle höchstens so viele Anfragen wie ohne.
	assert.equal(b.options[0].total.toFixed(2), a.options[0].total.toFixed(2));
	assert.ok(eager.calls.length <= plain.calls.length);
});

test("priors ändern nur die Reihenfolge, nie das Ergebnis", async () => {
	const DORTMUND = "8000080";
	const prices = (from, to) => (to === DORTMUND ? 12.99 : from === DORTMUND ? 9.99 : 20);
	const plain = await run(createApi(prices));
	// Absichtlich falsch gelernt: Dortmund sei sehr teuer.
	const priors = { [`8011160-${DORTMUND}`]: 5, [`${DORTMUND}-8000207`]: 5 };
	const taught = await run(createApi(prices), OPTS, { priors });
	assert.equal(taught.options[0].station.name, "Dortmund Hbf");
	assert.equal(taught.options[0].total.toFixed(2), plain.options[0].total.toFixed(2));
	assert.ok(plain.observations.some((entry) => entry.key === `8011160-${DORTMUND}` && entry.ratio > 0));
});

test("offline: rechnet nur mit dem Zwischenspeicher und stellt keine Anfrage", async () => {
	const DORTMUND = "8000080";
	const api = createApi(() => 20);
	api.peekDay = async (body) => {
		const from = extIdOf(body.abfahrtsHalt);
		const to = extIdOf(body.ankunftsHalt);
		// Nur die beiden Tickets über Dortmund liegen schon vor.
		if (to === DORTMUND && from === "8011160") return { verbindungen: [sliceVerbindung(from, to, 12.99)] };
		if (from === DORTMUND) return { verbindungen: [sliceVerbindung(from, to, 9.99)] };
		return null;
	};
	const result = await Core.analyze({ verbindung, opts: OPTS, api, offline: true });
	assert.equal(api.calls.length, 0);
	assert.equal(result.options[0].station.name, "Dortmund Hbf");
	assert.equal(result.options[0].total.toFixed(2), "22.98");
	assert.equal(result.stats.failed, 0);
});

test("anderer Zug: früherer, günstigerer Zug bis zum Teilungsbahnhof als eigene Möglichkeit", async () => {
	const BERLIN = "8011160";
	const DORTMUND = "8000080";
	const shift = (iso, minutes) => new Date(Date.parse(iso + "Z") + minutes * 60000).toISOString().slice(0, 19);
	const earlier = (from, to, price, minutes) => {
		const trip = sliceVerbindung(from, to, price);
		trip.verbindungsAbschnitte = trip.verbindungsAbschnitte.map((abschnitt) => ({
			...abschnitt,
			verkehrsmittel: { ...abschnitt.verkehrsmittel, name: "ICE 9000" },
			abfahrtsZeitpunkt: shift(abschnitt.abfahrtsZeitpunkt, minutes),
			ankunftsZeitpunkt: shift(abschnitt.ankunftsZeitpunkt, minutes),
			halte: abschnitt.halte.map((halt) => ({
				...halt,
				...(halt.abfahrtsZeitpunkt && { abfahrtsZeitpunkt: shift(halt.abfahrtsZeitpunkt, minutes) }),
				...(halt.ankunftsZeitpunkt && { ankunftsZeitpunkt: shift(halt.ankunftsZeitpunkt, minutes) }),
			})),
		}));
		return trip;
	};
	const api = createApi((from) => (from === DORTMUND ? 9.99 : 20));
	const search = api.search;
	api.search = async (body) => {
		const response = await search(body);
		// Ohne den Lockvogel: Hier geht es nur um den früheren Zug.
		response.verbindungen = response.verbindungen.filter(
			(trip) => trip.verbindungsAbschnitte[0]?.verkehrsmittel?.name !== "ICE 9999"
		);
		const from = extIdOf(body.abfahrtsHalt);
		const to = extIdOf(body.ankunftsHalt);
		// Eine halbe Stunde früher fährt ein Zug für 5 € nach Dortmund.
		if (from === BERLIN && to === DORTMUND) response.verbindungen.push(earlier(from, to, 5, -30));
		return response;
	};
	const result = await run(api);

	// Mit denselben Zügen lohnt nichts (20 + 9,99 > 27,99).
	assert.equal(result.options.length, 0);
	assert.equal(result.alternatives.length, 1);
	const [other] = result.alternatives;
	assert.equal(other.otherTrain.part, "first");
	assert.equal(other.otherTrain.station.name, "Dortmund Hbf");
	assert.equal(other.total.toFixed(2), "14.99");
	assert.deepEqual(other.segments[0].legs.map((leg) => leg.name), ["ICE 9000"]);
});

test("multi: false prüft nur zwei Tickets und meldet, dass drei noch etwas bringen könnten", async () => {
	const HANNOVER = "8000152";
	const DORTMUND = "8000080";
	const prices = (from, to) => {
		if (from === "8011160" && to === HANNOVER) return 8;
		if (from === HANNOVER && to === DORTMUND) return 5;
		if (from === DORTMUND) return 6;
		return 20;
	};
	const two = createApi(prices);
	const twoResult = await run(two, OPTS, { multi: false });
	// Ohne die zweite Phase bleibt es bei zwei Tickets über Dortmund (26 €).
	assert.equal(twoResult.options[0].segments.length, 2);
	assert.equal(twoResult.options[0].total.toFixed(2), "26.00");
	assert.equal(twoResult.stats.combos, 0);
	assert.equal(twoResult.stats.multiOpen, true);

	const all = createApi(prices);
	const allResult = await run(all, OPTS);
	assert.equal(allResult.options[0].total.toFixed(2), "19.00");
	assert.ok(two.calls.length < all.calls.length);
});

test("Anschlussrisiko: mehr Umstiegszeit und pünktlichere Züge erhöhen die Chance", () => {
	const usual = { mean: 5, onTime: 78 };
	assert.equal(Core.transferOdds(2, usual), 0); // weniger als die Wechselzeit
	assert.ok(Core.transferOdds(8, usual) < Core.transferOdds(15, usual));
	assert.ok(Core.transferOdds(15, usual) < Core.transferOdds(30, usual));
	assert.ok(Core.transferOdds(30, usual) > 0.95);
	// Ein oft verspäteter Zug ist bei gleicher Umstiegszeit riskanter.
	assert.ok(Core.transferOdds(10, { mean: 15, onTime: 26 }) < Core.transferOdds(10, { mean: 2, onTime: 90 }));
	// Ohne Eintrag gilt ein vorsichtiger Durchschnitt, nie "sicher".
	assert.ok(Core.transferOdds(10, null) > 0.5 && Core.transferOdds(10, null) < 1);
});

test("Anschlussrisiko: zählt nur Umstiege, an denen Ticket und Zug wechseln", () => {
	const leg = (name, departure, arrival) => ({ name, departure, arrival });
	const table = { trains: { ICE101: [5, 78] } };
	// Sitzenbleiben: derselbe Zug auf beiden Tickets.
	const stay = {
		stations: [{ name: "Hannover Hbf" }],
		segments: [
			{ legs: [leg("ICE 101", "2024-12-18T00:22:00", "2024-12-18T02:00:00")] },
			{ legs: [leg("ICE 101", "2024-12-18T02:03:00", "2024-12-18T05:21:00")] },
		],
	};
	assert.deepEqual(Core.optionRisk(stay, table), { changes: [], odds: 1 });

	const change = {
		stations: [{ name: "Dortmund Hbf" }],
		segments: [
			{ legs: [leg("ICE 101", "2024-12-18T00:22:00", "2024-12-18T05:21:00")] },
			{ legs: [leg("IC 2040", "2024-12-18T05:36:00", "2024-12-18T06:47:00")] },
		],
	};
	const risk = Core.optionRisk(change, table);
	assert.equal(risk.changes.length, 1);
	assert.equal(risk.changes[0].minutes, 15);
	assert.equal(risk.changes[0].measured, true);
	assert.equal(risk.odds, Core.transferOdds(15, { mean: 5, onTime: 78 }));
});

test("Deutschlandticket: Nahverkehr hinter dem Umstieg kostet weder Geld noch eine Anfrage", async () => {
	// Zweiter Zug als Regionalzug: Dortmund → Köln gilt dann mit dem Deutschlandticket.
	const regional = {
		...verbindung,
		verbindungsAbschnitte: verbindung.verbindungsAbschnitte.map((abschnitt, index) =>
			index === 1
				? { ...abschnitt, verkehrsmittel: { ...abschnitt.verkehrsmittel, name: "RE 1", produktGattung: "REGIONAL", kategorie: "RE" } }
				: abschnitt
		),
	};
	const DORTMUND = "8000080";
	const KOELN = "8000207";
	const api = createApi(() => 20);
	const result = await Core.analyze({
		verbindung: regional,
		opts: { ...OPTS, deutschlandTicket: true },
		api,
		sleep: async () => {},
		maxSplitPoints: 5,
		multi: false,
	});
	const searches = api.calls.filter((call) => call.type === "search");
	// Die abgedeckte Strecke Dortmund → Köln wird nie angefragt.
	assert.ok(!searches.some((call) => extIdOf(call.body.abfahrtsHalt) === DORTMUND && extIdOf(call.body.ankunftsHalt) === KOELN));
	// Der Umstieg an der Grenze zwischen Fern- und Nahverkehr wird als Erstes geprüft.
	assert.equal(extIdOf(searches[0].body.ankunftsHalt), DORTMUND);
	// Beste Aufteilung: Fernzug bis Dortmund (20 €), danach Deutschlandticket (0 €).
	const best = result.options[0];
	assert.equal(best.total, 20);
	assert.equal(best.prices.at(-1).coveredByDeutschlandTicket, true);
	assert.deepEqual(best.segments.at(-1).legs.map((leg) => leg.name), ["RE 1"]);
});

test("Deutschlandticket: beide Teil-Tickets in der 1. Klasse bepreisen", async () => {
	const dortmund = "8000080";
	const koeln = "8000207";
	const asRegional = (trip) => ({
		...trip,
		verbindungsAbschnitte: trip.verbindungsAbschnitte.map((section) =>
			section.verkehrsmittel.name === "IC 2040"
				? { ...section, verkehrsmittel: { ...section.verkehrsmittel, name: "RE 1", produktGattung: "REGIONAL", kategorie: "RE" } }
				: section
		),
	});
	const calls = [];
	const api = {
		search: async (body) => {
			const from = extIdOf(body.abfahrtsHalt);
			const to = extIdOf(body.ankunftsHalt);
			calls.push([from, to, body.klasse]);
			const amount = from === dortmund && to === koeln ? 5 : to === dortmund ? 20 : 100;
			return { verbindungen: [asRegional(sliceVerbindung(from, to, amount))] };
		},
	};
	const analyze = (travelClass) => Core.analyze({
		verbindung: asRegional(verbindung),
		opts: { ...OPTS, travelClass, deutschlandTicket: true },
		api,
		sleep: async () => {},
		multi: false,
	});
	const first = await analyze(1);
	assert.ok(calls.some(([from, to, klasse]) => from === dortmund && to === koeln && klasse === "KLASSE_1"));
	assert.equal(first.options[0].total, 25);
	assert.deepEqual(first.options[0].prices, [
		{ amount: 20, coveredByDeutschlandTicket: false },
		{ amount: 5, coveredByDeutschlandTicket: false },
	]);
	calls.length = 0;
	const second = await analyze(2);
	assert.ok(!calls.some(([from, to]) => from === dortmund && to === koeln));
	assert.equal(second.options[0].total, 20);
	assert.deepEqual(second.options[0].prices[1], { amount: 0, coveredByDeutschlandTicket: true });
});

test("andere Züge: beide Teilstrecken mit anderem Zug werden kombiniert, ohne weitere Anfrage", async () => {
	const BERLIN = "8011160";
	const DORTMUND = "8000080";
	const shift = (iso, minutes) => new Date(Date.parse(iso + "Z") + minutes * 60000).toISOString().slice(0, 19);
	const moved = (from, to, price, minutes, name) => {
		const trip = sliceVerbindung(from, to, price);
		trip.verbindungsAbschnitte = trip.verbindungsAbschnitte.map((abschnitt) => ({
			...abschnitt,
			verkehrsmittel: { ...abschnitt.verkehrsmittel, name },
			abfahrtsZeitpunkt: shift(abschnitt.abfahrtsZeitpunkt, minutes),
			ankunftsZeitpunkt: shift(abschnitt.ankunftsZeitpunkt, minutes),
			halte: abschnitt.halte.map((halt) => ({
				...halt,
				...(halt.abfahrtsZeitpunkt && { abfahrtsZeitpunkt: shift(halt.abfahrtsZeitpunkt, minutes) }),
				...(halt.ankunftsZeitpunkt && { ankunftsZeitpunkt: shift(halt.ankunftsZeitpunkt, minutes) }),
			})),
		}));
		return trip;
	};
	const api = createApi((from) => (from === DORTMUND ? 9.99 : 20));
	const search = api.search;
	api.search = async (body) => {
		const response = await search(body);
		response.verbindungen = response.verbindungen.filter(
			(trip) => trip.verbindungsAbschnitte[0]?.verkehrsmittel?.name !== "ICE 9999"
		);
		const from = extIdOf(body.abfahrtsHalt);
		const to = extIdOf(body.ankunftsHalt);
		// Früherer Zug nach Dortmund für 5 €, späterer Zug ab Dortmund für 3 €.
		if (from === BERLIN && to === DORTMUND) response.verbindungen.push(moved(from, to, 5, -30, "ICE 9000"));
		if (from === DORTMUND) response.verbindungen.push(moved(from, to, 3, 20, "RE 77"));
		return response;
	};
	const result = await run(api);
	const calls = api.calls.length;

	const parts = result.alternatives.map((other) => other.otherTrain.part);
	assert.deepEqual(parts, ["both", "first", "last"]);
	const [both, first, last] = result.alternatives;
	assert.equal(both.total.toFixed(2), "8.00");
	assert.deepEqual(both.segments.map((segment) => segment.legs[0].name), ["ICE 9000", "RE 77"]);
	assert.equal(first.total.toFixed(2), "14.99");
	assert.equal(last.total.toFixed(2), "23.00");
	// Die Kombinationen stammen aus denselben Antworten: keine Anfrage mehr.
	assert.equal(api.calls.length, calls);

	// Drei Kompromisse: am günstigsten ist die Kombination; sicherer ist, wer länger Zeit zum Umsteigen hat.
	const choices = Core.pickChoices(result.alternatives, null);
	assert.equal(choices[0].kind, "cheapest");
	assert.equal(choices[0].option, both);
});

test("pickChoices: günstigste, sicherste und schnellste Möglichkeit – nur wenn sie sich spürbar unterscheiden", () => {
	const leg = (name, departure, arrival) => ({ name, departure, arrival });
	const option = (total, legsA, legsB) => ({
		total,
		savings: 50 - total,
		stations: [{ name: "Mitte", extId: "1" }],
		segments: [{ legs: legsA }, { legs: legsB }],
	});
	// Knapper Umstieg (6 Min), am günstigsten.
	const cheap = option(20, [leg("ICE 1", "2026-01-01T08:00:00", "2026-01-01T10:00:00")], [leg("RE 2", "2026-01-01T10:06:00", "2026-01-01T12:00:00")]);
	// Derselbe Zug: kein Anschlussrisiko, etwas teurer.
	const safe = option(30, [leg("ICE 1", "2026-01-01T08:00:00", "2026-01-01T10:00:00")], [leg("ICE 1", "2026-01-01T10:02:00", "2026-01-01T12:00:00")]);
	// Eine halbe Stunde schneller, aber teurer und mit Umstieg.
	const fast = option(40, [leg("ICE 3", "2026-01-01T08:20:00", "2026-01-01T10:00:00")], [leg("ICE 4", "2026-01-01T10:20:00", "2026-01-01T11:50:00")]);

	const choices = Core.pickChoices([safe, fast, cheap], null);
	assert.deepEqual(choices.map((choice) => choice.kind), ["cheapest", "safest", "fastest"]);
	assert.deepEqual(choices.map((choice) => choice.option), [cheap, safe, fast]);
	assert.equal(choices[1].odds, 1);
	assert.equal(choices[0].minutes, 240);
	assert.equal(choices[2].minutes, 210);

	// Nur eine Möglichkeit oder kein spürbarer Unterschied: nichts abzuwägen.
	assert.deepEqual(Core.pickChoices([safe], null).map((choice) => choice.kind), ["cheapest"]);
	assert.deepEqual(Core.pickChoices([], null), []);
});

test("über das Ziel hinaus: günstigeres Ticket bis zu einem späteren Halt desselben Zuges", async () => {
	const original = Core.normalizeJourney(verbindung);
	const last = verbindung.verbindungsAbschnitte.at(-1);
	const koeln = last.halte.at(-1);
	const day = koeln.ankunftsZeitpunkt.slice(0, 11);
	const halt = (name, extId, arrival) => ({
		id: koeln.id.replace(koeln.extId, extId).replace(koeln.name, name),
		extId,
		name,
		ankunftsZeitpunkt: `${day}${arrival}:00`,
		abfahrtsZeitpunkt: `${day}${arrival}:00`,
	});
	const BONN = halt("Bonn Hbf", "8000044", "07:10");
	const KOBLENZ = halt("Koblenz Hbf", "8000206", "07:45");
	const run = { halte: [...last.halte.slice(0, -1), { ...koeln, abfahrtsZeitpunkt: `${day}06:50:00` }, BONN, KOBLENZ] };
	const extended = (stop, price) => ({
		...verbindung,
		angebotsPreis: { betrag: price, waehrung: "EUR" },
		verbindungsAbschnitte: [
			...verbindung.verbindungsAbschnitte.slice(0, -1),
			{
				...last,
				ankunftsZeitpunkt: stop.ankunftsZeitpunkt,
				halte: run.halte.slice(0, run.halte.indexOf(stop) + 1),
			},
		],
	});
	const asked = [];
	const api = {
		trainRun: async (journeyId) => {
			asked.push(`run:${journeyId === last.journeyId}`);
			return run;
		},
		search: async (body) => {
			const to = extIdOf(body.ankunftsHalt);
			asked.push(to);
			return { verbindungen: [to === BONN.extId ? extended(BONN, 19.99) : extended(KOBLENZ, 40)] };
		},
	};
	const found = await Core.analyzeBeyond({ original, opts: OPTS, api, best: 27.99 });
	assert.deepEqual(asked, ["run:true", BONN.extId, KOBLENZ.extId]);
	assert.equal(found.reason, "found");
	assert.equal(found.options.length, 1);
	assert.equal(found.options[0].beyond.name, "Bonn Hbf");
	assert.equal(found.options[0].exitAt.name, "Köln Hbf");
	assert.equal(found.options[0].savings.toFixed(2), "8.00");

	// Der Zug endet am Ziel: keine Preisanfrage.
	asked.length = 0;
	const ends = await Core.analyzeBeyond({
		original, opts: OPTS, best: 27.99,
		api: { ...api, trainRun: async () => ({ halte: last.halte }) },
	});
	assert.equal(ends.reason, "ends");
	assert.deepEqual(asked, []);

	// Eine Ablehnung von bahn.de wird nicht verschluckt.
	const blocked = Object.assign(new Error("429"), { status: 429 });
	await assert.rejects(
		Core.analyzeBeyond({ original, opts: OPTS, best: 27.99, api: { ...api, search: async () => { throw blocked; } } }),
		blocked
	);
});

test("Gedächtnis: schon bekannte Preise kosten keine Anfrage und zählen als wiederverwendet", async () => {
	const DORTMUND = "8000080";
	const prices = (from, to) => (to === DORTMUND ? 12.99 : from === DORTMUND ? 9.99 : 20);
	const fresh = await run(createApi(prices), OPTS, { multi: false });
	const api = createApi(prices);
	// Beide Tickets über Dortmund hat bahn.de schon einmal geliefert (z. B. von der Seite mitgelesen).
	api.peekDay = async (body) => {
		const from = extIdOf(body.abfahrtsHalt);
		const to = extIdOf(body.ankunftsHalt);
		if ((from === "8011160" && to === DORTMUND) || (from === DORTMUND && to === "8000207")) {
			return { verbindungen: [sliceVerbindung(from, to, prices(from, to))] };
		}
		return null;
	};
	const found = [];
	const result = await run(api, OPTS, { multi: false, onProgress: (p) => p.phase === "found" && found.push(p.option) });
	assert.equal(result.options[0].total.toFixed(2), fresh.options[0].total.toFixed(2));
	assert.equal(result.stats.reused, 2);
	// Der Fund aus dem Gedächtnis steht sofort da, vor der ersten Anfrage.
	assert.equal(found[0].total.toFixed(2), "22.98");
	const searches = (a) => a.calls.filter((c) => c.type === "search");
	// Die bekannten Teilstrecken werden nicht noch einmal gefragt.
	assert.ok(!searches(api).some((c) => extIdOf(c.body.abfahrtsHalt) === DORTMUND && extIdOf(c.body.ankunftsHalt) === "8000207"));
});

test("erste Phase: das längere Ticket zuerst – ist es allein zu teuer, entfällt das andere", async () => {
	const DORTMUND = "8000080";
	// Dortmund liegt kurz vor dem Ziel: Das lange Ticket Berlin → Dortmund kostet schon 80 €.
	const prices = (from, to) => (from === "8011160" && to === DORTMUND ? 80 : 30);
	const api = createApi(prices);
	const result = await Core.analyze({
		verbindung: { ...verbindung, angebotsPreis: { betrag: 70, waehrung: "EUR" } },
		opts: OPTS, api, sleep: async () => {}, multi: false,
	});
	const asked = api.calls.filter((c) => c.type === "search").map((c) => `${extIdOf(c.body.abfahrtsHalt)}-${extIdOf(c.body.ankunftsHalt)}`);
	assert.ok(asked.includes(`8011160-${DORTMUND}`));
	assert.ok(!asked.includes(`${DORTMUND}-8000207`));
	assert.ok(result.stats.spared >= 1);
});

test("Früher beenden: spart in der ersten Phase Anfragen, ohne den besten Fund zu verlieren", async () => {
	const DORTMUND = "8000080";
	const prices = (from, to) => (to === DORTMUND ? 32.99 : from === DORTMUND ? 9.99 : 60);
	const count = async (stopGain) => {
		const api = createApi(prices);
		const result = await Core.analyze({
			verbindung: { ...verbindung, angebotsPreis: { betrag: 70, waehrung: "EUR" } },
			opts: OPTS, api, sleep: async () => {}, multi: false, stopGain,
		});
		return { requests: api.calls.filter((c) => c.type === "search").length, best: result.options[0] };
	};
	const exact = await count(0);
	const early = await count(1);
	assert.equal(early.best.total.toFixed(2), exact.best.total.toFixed(2));
	assert.equal(early.best.station.name, "Dortmund Hbf");
	assert.ok(early.requests <= exact.requests);
});
