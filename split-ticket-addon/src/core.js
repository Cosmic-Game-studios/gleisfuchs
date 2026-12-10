// SPDX-License-Identifier: AGPL-3.0-only
//
// Kernlogik von Gleisfuchs: keine DOM- und keine Netzwerkzugriffe,
// damit sie sich ohne Browser testen lässt. Die Netzwerkaufrufe kommen als
// `api`-Objekt von außen (siehe content.js).
//
// Das Verfahren (Teilungspunkte aus den Zwischenhalten ableiten, beide
// Teilstrecken einzeln anfragen, Summe mit dem Originalpreis vergleichen) und
// die Deutschlandticket-Streckentabelle stammen aus dem Projekt BetterBahn
// (https://github.com/BetterBahn/betterbahn, AGPL-3.0-only).

(function (root) {
	"use strict";

	const ALL_PRODUCTS = [
		"ICE",
		"EC_IC",
		"IR",
		"REGIONAL",
		"SBAHN",
		"BUS",
		"SCHIFF",
		"UBAHN",
		"TRAM",
		"ANRUFPFLICHTIG",
	];
	const LONG_DISTANCE = ["ICE", "EC_IC", "IR"];
	const MATCH_TOLERANCE_MS = 60_000;
	// 452 und 403 kommen vom Bot-Schutz von bahn.de, 429 heißt "zu viele Anfragen".
	const BLOCKED_STATUS = [403, 429, 452];
	const MAX_CONSECUTIVE_FAILURES = 3;
	// Obergrenze je Verbindung: höchstens so viele Bahnhöfe (= doppelt so viele Anfragen).
	const DEFAULT_MAX_SPLIT_POINTS = 12;
	// Höchstens so viele zusätzliche Anfragen für Teilungen in drei und mehr Tickets.
	const DEFAULT_MAX_COMBOS = 4;

	class BlockedError extends Error {}
	class CancelledError extends Error {}

	/** Zieht die Verbindungs-ID aus einem "Teilen"-Text oder -Link von bahn.de. */
	function parseVbid(text) {
		const input = String(text ?? "").trim();
		const fromUrl = input.match(/vbid=([\w-]+)/);
		if (fromUrl) return fromUrl[1];
		return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input)
			? input
			: null;
	}

	/**
	 * Liest die Suche aus der Adresse der bahn.de-Ergebnisseite. bahn.de legt Start, Ziel,
	 * Zeit, Klasse, BahnCard und Deutschlandticket hinter dem "#" ab.
	 */
	function parseSearchFromUrl(href) {
		let url;
		try {
			url = new URL(href);
		} catch {
			return null;
		}
		if (!url.pathname.includes("/buchung/fahrplan/suche")) return null;

		const params = new URLSearchParams(url.hash.replace(/^#/, ""));
		const fromId = params.get("soid");
		const toId = params.get("zoid");
		const when = params.get("hd");
		if (!fromId || !toId || !when || Number.isNaN(Date.parse(when))) return null;

		// r = Reisendentyp:Ermäßigung:Klasse:Anzahl, Ermäßigung 17 = BahnCard 25, 23 = BahnCard 50
		const discount = (params.get("r") ?? "").split(":")[1];

		return {
			from: { id: fromId, name: params.get("so") || "Start" },
			to: { id: toId, name: params.get("zo") || "Ziel" },
			when,
			arrivalSearch: params.get("hza") === "A",
			// "Schnellste Verbindungen anzeigen" (s): fehlt der Wert, wie bisher eingeschaltet.
			fast: params.get("s") !== "false",
			opts: {
				travelClass: params.get("kl") === "1" ? 1 : 2,
				bahnCard: discount === "17" ? 25 : discount === "23" ? 50 : null,
				deutschlandTicket: params.get("dltv") === "true",
			},
		};
	}

	// ---------------------------------------------------------------- Anfragen

	function travellerType(age) {
		if (age === null || age === undefined) return "ERWACHSENER";
		if (age < 6) return "KLEINKIND";
		if (age < 15) return "FAMILIENKIND";
		if (age < 27) return "JUGENDLICHER";
		if (age < 65) return "ERWACHSENER";
		return "SENIOR";
	}

	/** opts: { travelClass: 1|2, bahnCard: 25|50|null, age: number|null, deutschlandTicket: boolean } */
	function travellerFields(opts) {
		const klasse = opts.travelClass === 1 ? "KLASSE_1" : "KLASSE_2";
		const ermaessigung = opts.bahnCard
			? { art: `BAHNCARD${opts.bahnCard}`, klasse }
			: { art: "KEINE_ERMAESSIGUNG", klasse: "KLASSENLOS" };
		const hasAge = opts.age !== null && opts.age !== undefined;

		return {
			klasse,
			reisende: [
				{
					typ: travellerType(opts.age),
					ermaessigungen: [ermaessigung],
					alter: hasAge ? [String(opts.age)] : [],
					anzahl: 1,
				},
			],
		};
	}

	function buildReconBody(vbidResponse, opts) {
		return {
			...travellerFields(opts),
			anfrageZeitpunkt: vbidResponse.hinfahrtDatum,
			ctxRecon: vbidResponse.hinfahrtRecon,
			reservierungsKontingenteVorhanden: false,
			nurDeutschlandTicketVerbindungen: false,
			deutschlandTicketVorhanden: Boolean(opts.deutschlandTicket),
			sitzplatzOnly: false,
		};
	}

	/** Dieselbe Anfrage, die bahn.de für die Ergebnisliste stellt. */
	function buildListBody(search, opts) {
		return {
			...buildSearchBody(search.from, search.to, search.when, opts),
			ankunftSuche: search.arrivalSearch ? "ANKUNFT" : "ABFAHRT",
			// Wie auf bahn.de eingestellt, damit die Anfrage genau der der Seite entspricht.
			schnelleVerbindungen: search.fast ?? true,
		};
	}

	/**
	 * Was eine Suchanfrage inhaltlich ausmacht, unabhängig von Feldreihenfolge und Schreibweise.
	 * So lässt sich eine Anfrage, die bahn.de selbst gestellt hat, mit unserer vergleichen.
	 * Ohne withTime zählt nur der Tag (Tagesübersicht liefert ohnehin den ganzen Tag).
	 */
	function requestKey(body, { withTime = false } = {}) {
		const station = (id) => String(id ?? "").match(/@L=(\d+)/)?.[1] ?? String(id ?? "");
		const traveller = (person) => ({
			typ: person.typ,
			anzahl: person.anzahl ?? 1,
			alter: (person.alter ?? []).map(String).sort(),
			// "Keine Ermäßigung" schreibt bahn.de mal mit, mal ohne Klasse: gleich behandeln.
			ermaessigungen: (person.ermaessigungen ?? [])
				.filter((item) => item.art !== "KEINE_ERMAESSIGUNG")
				.map((item) => `${item.art}:${item.klasse}`)
				.sort(),
		});
		const when = String(body.anfrageZeitpunkt ?? "");
		return JSON.stringify({
			from: station(body.abfahrtsHalt),
			to: station(body.ankunftsHalt),
			when: withTime ? when.slice(0, 16) : when.slice(0, 10),
			arrival: withTime ? body.ankunftSuche === "ANKUNFT" : undefined,
			klasse: body.klasse,
			reisende: (body.reisende ?? []).map(traveller),
			produkte: [...(body.produktgattungen ?? ALL_PRODUCTS)].sort(),
			schnell: Boolean(body.schnelleVerbindungen),
			maxUmstiege: body.maxUmstiege ?? null,
			zwischenhalte: body.zwischenhalte ?? [],
			deutschlandTicket: Boolean(body.deutschlandTicketVorhanden),
			nurDeutschlandTicket: Boolean(body.nurDeutschlandTicketVerbindungen),
		});
	}

	function buildSearchBody(from, to, departure, opts) {
		return {
			abfahrtsHalt: from.id,
			ankunftsHalt: to.id,
			anfrageZeitpunkt: departure,
			ankunftSuche: "ABFAHRT",
			...travellerFields(opts),
			produktgattungen: ALL_PRODUCTS,
			// Auch langsamere Verbindungen zulassen, sonst fehlt oft genau der gesuchte Zug.
			schnelleVerbindungen: false,
			sitzplatzOnly: false,
			bikeCarriage: false,
			reservierungsKontingenteVorhanden: false,
			nurDeutschlandTicketVerbindungen: false,
			deutschlandTicketVorhanden: Boolean(opts.deutschlandTicket),
		};
	}

	// ------------------------------------------------------------ Verbindungen

	function toStation(halt) {
		const extId = halt.extId ?? halt.id?.match(/@L=(\d+)/)?.[1];
		return {
			id: halt.id ?? `A=1@L=${extId}@`,
			extId,
			name: halt.name ?? "Unbekannt",
		};
	}

	/**
	 * Planzeit eines Halts oder Abschnitts. bahn.de liefert sie heute als
	 * { abfahrt: { sollzeit } }, ältere Antworten als abfahrtsZeitpunkt.
	 */
	function plannedTime(source, kind) {
		return source[kind]?.sollzeit ?? source[`${kind}sZeitpunkt`] ?? null;
	}

	/** Bringt eine "verbindung" der bahn.de-Schnittstelle in eine schlanke Form. Fußwege entfallen. */
	function normalizeJourney(verbindung) {
		const legs = [];

		for (const abschnitt of verbindung.verbindungsAbschnitte ?? []) {
			const typ = abschnitt.verkehrsmittel?.typ;
			const halte = abschnitt.halte ?? [];
			if (typ === "WALK" || typ === "TRANSFER" || halte.length < 2) continue;

			const stops = halte.map((halt) => ({
				...toStation(halt),
				arrival: plannedTime(halt, "ankunft"),
				departure: plannedTime(halt, "abfahrt"),
			}));

			legs.push({
				name: abschnitt.verkehrsmittel?.name ?? "Zug",
				product: abschnitt.verkehrsmittel?.produktGattung ?? "",
				category: abschnitt.verkehrsmittel?.kategorie ?? "",
				// Kennung des Zuglaufs bei bahn.de; damit lässt sich der ganze Laufweg abfragen.
				journeyId: abschnitt.journeyId ?? null,
				from: stops[0],
				to: stops.at(-1),
				departure: plannedTime(abschnitt, "abfahrt") ?? stops[0].departure,
				arrival: plannedTime(abschnitt, "ankunft") ?? stops.at(-1).arrival,
				stops,
			});
		}

		const amount = verbindung.angebotsPreis?.betrag;

		return {
			legs,
			// Kennung der Fahrt bei bahn.de; damit lässt sich genau diese Fahrt wieder öffnen.
			recon: verbindung.ctxRecon ?? null,
			// Ein Teilpreis deckt nicht die ganze Strecke ab und taugt nicht zum Vergleich.
			price:
				typeof amount === "number" && !verbindung.hasTeilpreis ? amount : null,
		};
	}

	/**
	 * Abfahrt und Ankunft einer Verbindung so, wie sie in der Ergebnisliste von bahn.de stehen
	 * ("08:29-13:03"), dazu der Reisetag. Fußwege zählen mit: Die Liste zeigt sie ebenso.
	 */
	function listTimes(verbindung) {
		const abschnitte = verbindung?.verbindungsAbschnitte ?? [];
		const from = abschnitte.length ? plannedTime(abschnitte[0], "abfahrt") : null;
		const to = abschnitte.length ? plannedTime(abschnitte.at(-1), "ankunft") : null;
		if (typeof from !== "string" || typeof to !== "string") return null;
		return { key: `${from.slice(11, 16)}-${to.slice(11, 16)}`, day: from.slice(0, 10) };
	}

	/**
	 * Spartipp ohne eine einzige Anfrage: andere Abfahrten am selben Tag, die bahn.de schon
	 * geladen hat und die durchgehend deutlich weniger kosten als das Beste für diese Fahrt.
	 * trips: [{ raw, at }], original: die geprüfte Fahrt, best: ihr günstigster Preis.
	 * Antwort: höchstens `limit` Fahrten, die günstigste zuerst.
	 */
	function cheaperDepartures(trips, original, best, { minGain = 5, limit = 2 } = {}) {
		const first = original?.legs?.[0];
		const last = original?.legs?.at(-1);
		if (!first || !last || typeof best !== "number") return [];
		const day = first.departure?.slice(0, 10);
		const own = `${first.departure}|${last.arrival}`;
		const byKey = new Map();
		for (const { raw, at } of trips) {
			const times = listTimes(raw);
			const journey = normalizeJourney(raw);
			const start = journey.legs[0];
			const end = journey.legs.at(-1);
			if (!times || !start || journey.price === null || times.day !== day) continue;
			if (start.from.extId !== first.from.extId || end.to.extId !== last.to.extId) continue;
			if (`${start.departure}|${end.arrival}` === own) continue;
			// Dieselbe Fahrt steht oft mehrfach da: Es zählt der zuletzt geladene Preis.
			const known = byKey.get(times.key);
			if (!known || at >= known.at) byKey.set(times.key, { raw, journey, at, key: times.key, price: journey.price });
		}
		return [...byKey.values()]
			.filter((trip) => trip.price <= best - minGain + 0.005)
			.sort((a, b) => a.price - b.price || a.key.localeCompare(b.key))
			.slice(0, limit)
			.map(({ at, ...trip }) => ({ ...trip, gain: best - trip.price }));
	}

	/**
	 * Sucht zu einer Zeile der bahn.de-Liste die passende Verbindung aus den mitgelesenen
	 * Antworten. row: { key: "08:29-13:03", trains: ["ICE 505"], days: ["2026-12-17", …] }
	 * (Reisetage in der Reihenfolge, in der sie infrage kommen). trips: [{ raw, at }].
	 * Lieber keine Antwort als eine falsche: Bleiben zwei verschiedene Fahrten übrig, null.
	 */
	function findListTrip(trips, row) {
		let found = trips.filter((trip) => listTimes(trip.raw)?.key === row.key);
		const day = (row.days ?? []).find((value) => found.some((trip) => listTimes(trip.raw).day === value));
		if (row.days?.length) found = day ? found.filter((trip) => listTimes(trip.raw).day === day) : [];

		// Die Liste zeigt bei Regionalzügen die Linie ("RB31"), "name" ist dort aber die
		// Zugnummer ("81607"). Daher zählt jede Schreibweise, die bahn.de mitliefert.
		const rides = (trip) =>
			(trip.raw.verbindungsAbschnitte ?? [])
				.map((abschnitt) => abschnitt.verkehrsmittel ?? {})
				.filter((mittel) => mittel.typ !== "WALK" && mittel.typ !== "TRANSFER");
		const plain = (text) => String(text ?? "").replace(/\s+/g, "").toLowerCase();
		const wanted = (row.trains ?? []).map(plain);
		if (wanted.length) {
			const same = found.filter((trip) => {
				const shown = rides(trip);
				return shown.length === wanted.length &&
					shown.every((mittel, i) => [mittel.mittelText, mittel.name, mittel.langText].some((text) => plain(text) === wanted[i]));
			});
			if (same.length) found = same;
		}

		// Dieselbe Fahrt kann mehrfach mitgelesen worden sein, auch aus verschiedenen Antworten
		// mit mehr oder weniger Einzelheiten. Erkannt wird sie an Tag und Zügen; genommen wird
		// die Fassung mit Halten (ohne sie lässt sich nicht teilen), davon die neueste.
		const identity = (trip) =>
			JSON.stringify([listTimes(trip.raw).day, rides(trip).map((mittel) => mittel.nummer ?? mittel.name ?? "")]);
		if (new Set(found.map(identity)).size !== 1) return null;
		const legs = (trip) => normalizeJourney(trip.raw).legs.length;
		return found.reduce((a, b) => {
			const diff = legs(b) - legs(a);
			return diff > 0 || (diff === 0 && b.at > a.at) ? b : a;
		}).raw;
	}

	/**
	 * Zerlegt die Tagesbestpreis-Antwort von bahn.de in Zeitfenster. Eine einzige Anfrage
	 * liefert darin die günstigsten Fahrten des ganzen Tages samt Halten und Preis.
	 * Der Preis steht dort neben der Verbindung (abPreis) und wird hier eingesetzt, damit
	 * die Verbindungen genauso weiterverarbeitet werden können wie die der Ergebnisliste.
	 */
	function parseBestPrices(response) {
		const intervals = response?.intervalle ?? response?.tagesbestPreisIntervalle ?? [];
		return intervals
			.map((interval) => ({
				from: interval.ab ?? null,
				to: interval.bis ?? null,
				verbindungen: (interval.verbindungen ?? [])
					.filter((entry) => entry?.verbindung)
					.map((entry) => ({
						...entry.verbindung,
						angebotsPreis: entry.verbindung.angebotsPreis ?? entry.abPreis,
						hasTeilpreis: Boolean(entry.teilpreis ?? entry.verbindung.hasTeilpreis),
					})),
			}))
			.filter((interval) => interval.verbindungen.length > 0);
	}

	/**
	 * Behält von einer Verbindung nur, was das Addon braucht (Züge, Halte, Zeiten, Preis,
	 * Fahrtkennung). So lässt sie sich platzsparend merken, statt bahn.de erneut zu fragen.
	 */
	function slimVerbindung(verbindung) {
		const amount = verbindung.angebotsPreis?.betrag;
		return {
			ctxRecon: verbindung.ctxRecon,
			hasTeilpreis: Boolean(verbindung.hasTeilpreis),
			...(typeof amount === "number" && { angebotsPreis: { betrag: amount } }),
			verbindungsAbschnitte: (verbindung.verbindungsAbschnitte ?? []).map((abschnitt) => ({
				abfahrtsZeitpunkt: plannedTime(abschnitt, "abfahrt") ?? undefined,
				ankunftsZeitpunkt: plannedTime(abschnitt, "ankunft") ?? undefined,
				...(abschnitt.journeyId && { journeyId: abschnitt.journeyId }),
				verkehrsmittel: {
					typ: abschnitt.verkehrsmittel?.typ,
					name: abschnitt.verkehrsmittel?.name,
					produktGattung: abschnitt.verkehrsmittel?.produktGattung,
					kategorie: abschnitt.verkehrsmittel?.kategorie,
				},
				halte: (abschnitt.halte ?? []).map((halt) => ({
					id: halt.id,
					extId: halt.extId,
					name: halt.name,
					abfahrtsZeitpunkt: plannedTime(halt, "abfahrt") ?? undefined,
					ankunftsZeitpunkt: plannedTime(halt, "ankunft") ?? undefined,
				})),
			})),
		};
	}

	const trainKey = (leg) => leg.name.replace(/\s+/g, "").toUpperCase();

	/**
	 * Mögliche Teilungspunkte: jeder Zwischenhalt, an dem der Zug hält, und jeder
	 * Umsteigebahnhof. Jeder Bahnhof zählt nur einmal.
	 */
	function extractSplitPoints(journey) {
		const points = new Map();
		const { legs } = journey;

		legs.forEach((leg, legIndex) => {
			leg.stops.forEach((stop, stopIndex) => {
				const isFirst = stopIndex === 0;
				const isLast = stopIndex === leg.stops.length - 1;
				if (isFirst || points.has(stop.extId)) return;

				if (!isLast) {
					if (!stop.arrival || !stop.departure) return;
					points.set(stop.extId, {
						station: toStation(stop),
						arrival: stop.arrival,
						departure: stop.departure,
						firstTrains: legs.slice(0, legIndex + 1).map(trainKey),
						secondTrains: legs.slice(legIndex).map(trainKey),
					});
					return;
				}

				// Umsteigebahnhof: Ankunft mit diesem Zug, Weiterfahrt mit dem nächsten.
				const next = legs[legIndex + 1];
				if (!next || !stop.arrival) return;
				points.set(stop.extId, {
					station: toStation(stop),
					arrival: stop.arrival,
					departure: next.departure,
					transfer: true,
					// Bei einem Bahnhofswechsel beginnt das zweite Ticket am Abfahrtsbahnhof.
					secondOrigin: toStation(next.from),
					firstTrains: legs.slice(0, legIndex + 1).map(trainKey),
					secondTrains: legs.slice(legIndex + 1).map(trainKey),
				});
			});
		});

		return [...points.values()];
	}

	// Große Knoten des Fernverkehrs: Hier steigen viele ein und aus, hier ändern sich die
	// Sparpreise am ehesten. Verglichen wird ohne Leerzeichen und Groß-/Kleinschreibung.
	const MAJOR_HUBS = [
		"Frankfurt(Main)Hbf", "Frankfurt(M) Flughafen Fernbf", "Mannheim Hbf", "Köln Hbf", "Köln Messe/Deutz",
		"Hannover Hbf", "Nürnberg Hbf", "Fulda", "Kassel-Wilhelmshöhe", "Göttingen", "Würzburg Hbf",
		"Erfurt Hbf", "Leipzig Hbf", "Halle(Saale)Hbf", "Hamburg Hbf", "Hamburg-Harburg", "Berlin Hbf",
		"Berlin Südkreuz", "München Hbf", "Stuttgart Hbf", "Karlsruhe Hbf", "Dortmund Hbf", "Düsseldorf Hbf",
		"Duisburg Hbf", "Essen Hbf", "Hamm(Westf)Hbf", "Bielefeld Hbf", "Münster(Westf)Hbf", "Osnabrück Hbf",
		"Bremen Hbf", "Dresden Hbf", "Mainz Hbf", "Koblenz Hbf", "Siegburg/Bonn", "Bonn Hbf", "Ulm Hbf",
		"Augsburg Hbf", "Ingolstadt Hbf", "Regensburg Hbf", "Braunschweig Hbf", "Wolfsburg Hbf",
		"Magdeburg Hbf", "Heidelberg Hbf", "Darmstadt Hbf", "Saarbrücken Hbf", "Freiburg(Breisgau) Hbf",
	];
	// Bahnhöfe an oder nahe der Grenze: Bei Fahrten ins Ausland endet hier der deutsche Tarif,
	// eine Teilung bringt dort oft am meisten. Teil des Namens genügt ("Basel Bad Bf", "Basel SBB").
	const BORDER_STATIONS = [
		"Salzburg", "Kufstein", "Passau", "Basel", "Schaffhausen", "Konstanz", "Lindau", "Bad Schandau",
		"Frankfurt(Oder)", "Venlo", "Emmerich", "Oldenzaal", "Bad Bentheim", "Aachen", "Kehl", "Flensburg",
		"Padborg", "Görlitz", "Schirnding", "Furth im Wald", "Forbach", "Saarbrücken", "Cheb", "Innsbruck",
		"Strasbourg", "Straßburg", "Rotterdam", "Arnhem",
	];
	const plainName = (name) => String(name ?? "").replace(/\s+/g, "").toLowerCase();
	const HUB_SET = new Set(MAJOR_HUBS.map(plainName));
	const BORDER_PARTS = BORDER_STATIONS.map(plainName);
	const isMajorHub = (station) => HUB_SET.has(plainName(station.name));
	const isBorderStation = (station) => BORDER_PARTS.some((part) => plainName(station.name).includes(part));

	/**
	 * Wählt die aussichtsreichsten Teilungspunkte aus, damit eine Prüfung mit wenigen
	 * Anfragen an bahn.de auskommt. Bevorzugt werden Umsteigebahnhöfe, Grenzbahnhöfe,
	 * große Knoten, sonstige Hauptbahnhöfe, Halte mit längerem Aufenthalt und Bahnhöfe
	 * nahe der Streckenmitte.
	 */
	function limitSplitPoints(points, max, journey) {
		if (points.length <= max) return points;

		const start = journey ? Date.parse(journey.legs[0].departure) : NaN;
		const end = journey ? Date.parse(journey.legs.at(-1).arrival) : NaN;
		const score = (point, index) => {
			const dwellMinutes = (Date.parse(point.departure) - Date.parse(point.arrival)) / 60000;
			const position =
				end > start
					? (Date.parse(point.arrival) - start) / (end - start)
					: (index + 1) / (points.length + 1);
			return (
				(point.transfer ? 3 : 0) +
				// Mit Deutschlandticket: Hier wechselt die Fahrt zwischen Nah- und Fernverkehr.
				(point.ticketBorder ? 6 : 0) +
				(isBorderStation(point.station) ? 3 : 0) +
				(isMajorHub(point.station) ? 2 : /Hbf/i.test(point.station.name) ? 1 : 0) +
				(dwellMinutes >= 3 ? 1 : 0) +
				(1 - Math.abs(position - 0.5) * 2)
			);
		};

		const best = points
			.map((point, index) => ({ index, score: score(point, index) }))
			.sort((a, b) => b.score - a.score || a.index - b.index)
			.slice(0, max)
			.map((entry) => entry.index);
		// Reihenfolge der Strecke beibehalten.
		return points.filter((_, index) => best.includes(index));
	}

	const sameTime = (a, b) =>
		Math.abs(Date.parse(a) - Date.parse(b)) <= MATCH_TOLERANCE_MS;

	/** Sucht in einer Trefferliste genau die Fahrt mit denselben Zügen und Zeiten. */
	function findMatchingJourney(journeys, expected) {
		return (
			journeys.find(
				(journey) =>
					journey.legs.length > 0 &&
					sameTime(journey.legs[0].departure, expected.departure) &&
					sameTime(journey.legs.at(-1).arrival, expected.arrival) &&
					journey.legs.map(trainKey).join("|") === expected.trains.join("|")
			) ?? null
		);
	}

	// ------------------------------------------------------- Deutschlandticket

	// Fernverkehrsstrecken, auf denen das Deutschlandticket gilt (aus BetterBahn übernommen).
	const DEUTSCHLAND_TICKET_IC_ROUTES = [
		{
			stations: [
				"Berlin Hbf",
				"Flughafen BER",
				"Doberlug-Kirchhain",
				"Elsterwerda",
			],
			trains: ["IC", "ICE 1076"],
		},
		{
			stations: [
				"Berlin Südkreuz",
				"Berlin Spandau",
				"Berlin Gesundbrunnen",
				"Prenzlau",
			],
			trains: ["IC", "ICE"],
		},
		{
			stations: ["Potsdam", "Berlin Hbf", "Cottbus"],
			trains: ["IC 2431", "IC 2432"],
		},
		{ stations: ["Dresden", "Freiberg", "Chemnitz"] },
		{
			stations: [
				"Dortmund Hbf",
				"Witten Hbf",
				"Iserlohn-Letmathe",
				"Altena (Westf)",
				"Werdohl",
				"Plettenberg",
				"Finnentrop",
				"Lennestadt-Grevenbrück",
				"Lennestadt-Altenhundem",
				"Kreuztal",
				"Siegen-Weidenau",
				"Siegen Hbf",
				"Dillenburg",
			],
			trains: [
				"IC 2223",
				"IC 2225",
				"IC 2229",
				"IC 2323",
				"IC 2325",
				"IC 2327",
				"IC 2222",
				"IC 2224",
				"IC 2226",
				"IC 2320",
				"IC 2324",
				"IC 2326",
				"IC 2328",
			],
		},
		{
			stations: [
				"Bremen Hbf",
				"Delmenhorst",
				"Hude",
				"Oldenburg(Oldb)Hbf",
				"Bad Zwischenahn",
				"Westerstede-Ocholt",
				"Augustfehn",
				"Leer(Ostfriesl)",
				"Emden Hbf",
			],
		},
		{ stations: ["Rostock", "Ribnitz-Damgarten", "Velgast", "Stralsund"] },
		{ stations: ["Erfurt", "Weimar", "Jena", "Gera"] },
		{ stations: ["Stuttgart", "Horb", "Singen", "Konstanz"] },
	];

	const isFlixTrain = (leg) => /FLX|FLIXTRAIN/i.test(leg.name + leg.category);

	function isOnDeutschlandTicketIcRoute(leg) {
		const origin = leg.from.name.toLowerCase();
		const destination = leg.to.name.toLowerCase();
		const line = leg.name.toUpperCase().replace(/\s+/g, " ");

		return DEUTSCHLAND_TICKET_IC_ROUTES.some((route) => {
			const stations = route.stations.map((s) => s.toLowerCase());
			// Namensanfang statt Teilwort, sonst träfe z. B. "Hude" auch "Buxtehude".
			const onRoute = (name) =>
				stations.some((s) => name.startsWith(s) || s.startsWith(name));
			if (!onRoute(origin) || !onRoute(destination)) return false;
			if (!route.trains) return true;

			return route.trains.some((pattern) => {
				if (pattern === "IC") return line.includes("IC") && !line.includes("ICE");
				return line.includes(pattern);
			});
		});
	}

	function isLegCoveredByDeutschlandTicket(leg) {
		// Unbekannte Zuggattung: lieber den Preis zeigen als fälschlich "kostenlos".
		if (!leg.product || isFlixTrain(leg)) return false;
		return !LONG_DISTANCE.includes(leg.product) || isOnDeutschlandTicketIcRoute(leg);
	}

	// Das Deutschlandticket allein deckt keine Fahrt in der 1. Klasse ab.
	const usesDeutschlandTicketCoverage = (opts) => opts.deutschlandTicket && opts.travelClass !== 1;

	/** Preis, den der Reisende für diese Fahrt wirklich zahlt. null = unbekannt. */
	function effectivePrice(journey, opts) {
		if (
			usesDeutschlandTicketCoverage(opts) &&
			journey.legs.every(isLegCoveredByDeutschlandTicket)
		) {
			return { amount: 0, coveredByDeutschlandTicket: true };
		}
		return { amount: journey.price, coveredByDeutschlandTicket: false };
	}

	// ----------------------------------------------------------------- Analyse

	const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	/**
	 * Prüft alle Teilungspunkte einer Verbindung.
	 *
	 * Die Verbindung kommt entweder fertig als `verbindung` (aus der Ergebnisliste) oder
	 * wird über `vbid` (Link aus "Teilen") von bahn.de geladen.
	 *
	 * api: { getVerbindung(vbid), recon(body), search(body) } – jede Funktion liefert das
	 * geparste JSON oder wirft einen Fehler mit `status`.
	 *
	 * Wird die Suche unterwegs gesperrt oder abgebrochen, kommt das bisherige Ergebnis
	 * zurück; `stopped` enthält dann den Grund. `stats.checked` zählt die Bahnhöfe,
	 * für die beide Preise vorlagen.
	 */
	async function analyze({
		vbid,
		verbindung,
		opts,
		api,
		onProgress = () => {},
		signal,
		delayMs = 800,
		maxSplitPoints = DEFAULT_MAX_SPLIT_POINTS,
		maxCombos = DEFAULT_MAX_COMBOS,
		// Suche endet, wenn voraussichtlich höchstens noch so viele Euro zu holen sind.
		stopGain = 0,
		// Früher gesehene Preise je Bahnhofspaar ("von-nach" → Preis je Zeitanteil), nur zum Sortieren.
		priors = null,
		// Wie stark schwankende gelernte Preise in der Reihenfolge nach hinten rücken (0: gar nicht).
		spreadWeight = 0, // gemessen (test/prior-bench.js): bringt keine Ersparnis, daher aus
		// Ohne Netz: nur rechnen, was api.peekDay aus dem Zwischenspeicher liefert.
		// false: nur Aufteilungen in zwei Tickets; drei und mehr erst auf Wunsch (spart Anfragen).
		multi = true,
		offline = false,
		sleep = defaultSleep,
	}) {
		let requestCount = 0;

		// Alle Anfragen laufen nacheinander und mit Pause, um bahn.de nicht zu belasten.
		const call = async (fn) => {
			if (signal?.aborted) throw new CancelledError("Abgebrochen");
			if (requestCount++ > 0) await sleep(delayMs);
			if (signal?.aborted) throw new CancelledError("Abgebrochen");

			try {
				return await fn();
			} catch (error) {
				if (BLOCKED_STATUS.includes(error?.status)) {
					// Die Oberfläche liefert die fertige Erklärung mit (siehe content.js).
					throw Object.assign(new BlockedError(error.message), { cause: error });
				}
				throw error;
			}
		};

		if (!verbindung) {
			onProgress({ phase: "original" });
			const vbidResponse = await call(() => api.getVerbindung(vbid));
			const reconResponse = await call(() =>
				api.recon(buildReconBody(vbidResponse, opts))
			);
			verbindung = reconResponse?.verbindungen?.[0];
		}
		if (!verbindung) throw new Error("bahn.de hat keine Verbindung zu diesem Link geliefert.");

		const original = normalizeJourney(verbindung);
		if (original.legs.length === 0) {
			throw new Error("Die Verbindung enthält keine Zugfahrt.");
		}

		const originalPrice = effectivePrice(original, opts);
		const allSplitPoints = extractSplitPoints(original);
		// Mit Deutschlandticket ist der Umstieg zwischen Nah- und Fernverkehr der wichtigste
		// Teilungspunkt: Auf der einen Seite kostet die Fahrt dann nichts.
		if (usesDeutschlandTicketCoverage(opts)) {
			for (const point of allSplitPoints) {
				if (!point.transfer) continue;
				const before = original.legs[point.firstTrains.length - 1];
				const after = original.legs[point.firstTrains.length];
				point.ticketBorder =
					Boolean(before && after) &&
					isLegCoveredByDeutschlandTicket(before) !== isLegCoveredByDeutschlandTicket(after);
			}
		}
		const splitPoints = limitSplitPoints(allSplitPoints, maxSplitPoints, original);
		const origin = original.legs[0].from;
		const destination = original.legs.at(-1).to;
		const stats = {
			total: splitPoints.length,
			skipped: allSplitPoints.length - splitPoints.length,
			checked: 0,
			notFound: 0,
			noPrice: 0,
			failed: 0,
			combos: 0,
		};
		const priced = (journey) => {
			const price = journey ? effectivePrice(journey, opts) : null;
			return price && price.amount !== null ? { journey, price } : null;
		};
		const options = [];
		let stopped = null;
		let consecutiveFailures = 0;

		const searchSegment = async (from, to, expected) => {
			const body = buildSearchBody(from, to, expected.departure, opts);
			const read = (response) => {
				const journeys = (response?.verbindungen ?? []).map(normalizeJourney);
				const match = findMatchingJourney(journeys, expected);
				return { match, others: journeys.filter((journey) => journey !== match) };
			};

			if (offline) {
				const response = await api.peekDay?.(body);
				return response ? read(response) : { match: null, others: [], missing: true };
			}
			// Erst die Tagesabfrage: Sie liefert alle Züge des Tages auf dieser Teilstrecke
			// in einer Anfrage und wird für jede weitere Fahrt wiederverwendet.
			if (api.searchDay) {
				try {
					const found = read(await call(() => api.searchDay(body)));
					if (found.match) return found;
				} catch (error) {
					if (error instanceof BlockedError || error instanceof CancelledError) throw error;
					// Tagesabfrage nicht möglich: unten gezielt nach dieser einen Fahrt suchen.
				}
			}
			return read(await call(() => api.search(body)));
		};

		// Die Strecke als Graph: Knoten 0 ist der Start, 1 … n sind die Teilungsbahnhöfe in
		// Fahrtrichtung, n + 1 ist das Ziel. Jedes Teil-Ticket ist eine Kante mit seinem Preis.
		// Die günstigste Aufteilung ist der kürzeste Weg vom Start zum Ziel. Die Preise der
		// Kanten kosten aber Anfragen – also wird nur gefragt, was das Ergebnis noch ändern kann.
		const count = splitPoints.length;
		const END = count + 1;
		const keyOf = (a, b) => `${a}-${b}`;
		// Kante → { journey, price } (Preis bekannt) oder null (nicht zu haben). Fehlt: ungefragt.
		const edges = new Map();
		if (originalPrice.amount !== null) {
			edges.set(keyOf(0, END), { journey: original, price: originalPrice });
		}
		const legCount = original.legs.length;
		// Kanten, deren Preis ohne Anfrage feststeht (mit Deutschlandticket abgedeckt).
		const free = new Set();
		if (usesDeutschlandTicketCoverage(opts)) {
			// Liegt vor oder hinter einem Umstieg nur Nahverkehr, braucht es dafür kein Ticket –
			// und keine Anfrage: Die Züge und Zeiten stehen schon in der Fahrt selbst.
			const covered = { amount: 0, coveredByDeutschlandTicket: true };
			splitPoints.forEach((point, index) => {
				if (!point.transfer) return;
				const cut = point.firstTrains.length;
				const head = original.legs.slice(0, cut);
				const tail = original.legs.slice(cut);
				if (head.length && head.every(isLegCoveredByDeutschlandTicket)) {
					edges.set(keyOf(0, index + 1), { journey: { legs: head, recon: null, price: null }, price: covered });
					free.add(keyOf(0, index + 1));
				}
				if (tail.length && tail.every(isLegCoveredByDeutschlandTicket)) {
					edges.set(keyOf(index + 1, END), { journey: { legs: tail, recon: null, price: null }, price: covered });
					free.add(keyOf(index + 1, END));
				}
			});
		}

		/** Was für die Kante a → b bei bahn.de zu suchen ist; null, wenn dazwischen kein Zug fährt. */
		const edgeSpec = (a, b) => {
			const start = a === 0 ? null : splitPoints[a - 1];
			const stop = b === END ? null : splitPoints[b - 1];
			// Die Originalfahrt ist keine abfragbare Teilstrecke, auch wenn ihr Preis fehlt.
			if (!start && !stop) return null;
			let trains;
			if (!start) trains = stop.firstTrains;
			else if (!stop) trains = start.secondTrains;
			else {
				// Züge zwischen zwei Teilungsbahnhöfen: Ende des Tickets ab a, Anfang des Tickets bis b.
				const offset = legCount - start.secondTrains.length;
				trains = start.secondTrains.slice(0, stop.firstTrains.length - offset);
			}
			if (trains.length === 0) return null;
			return {
				// Bei einem Bahnhofswechsel beginnt das nächste Ticket am Abfahrtsbahnhof.
				from: start ? start.secondOrigin ?? start.station : origin,
				to: stop ? stop.station : destination,
				expected: {
					departure: start ? start.departure : original.legs[0].departure,
					arrival: stop ? stop.arrival : original.legs.at(-1).arrival,
					trains,
				},
			};
		};

		// Was die Abfragen ergeben haben – für die Zählung je Bahnhof am Ende.
		const edgeState = new Map(); // Kante → "priced" | "noPrice" | "notFound" | "failed" | "missing"
		// Andere Züge auf derselben Teilstrecke: stehen in derselben Antwort, kosten also nichts.
		const edgeOthers = new Map(); // Kante → [Fahrt, …]
		let asked = 0; // gesuchte Teilstrecken; eine kostet höchstens zwei Anfragen
		const reused = new Set(); // Kanten, deren Preis ohne Anfrage aus dem Gedächtnis kam
		let spared = 0; // zweite Tickets, deren Anfrage entfiel, weil sie nichts mehr ändern konnte
		/** Fragt den Preis der Kante a → b ab und merkt ihn. */
		const askEdge = async (a, b) => {
			const spec = edgeSpec(a, b);
			const key = keyOf(a, b);
			asked++;
			// Schlägt die Abfrage fehl, gilt die Kante als nicht zu haben und wird nicht wiederholt.
			edges.set(key, null);
			edgeState.set(key, "failed");
			const { match, others, missing } = await searchSegment(spec.from, spec.to, spec.expected);
			const edge = priced(match);
			edges.set(key, edge);
			edgeState.set(key, missing ? "missing" : edge ? "priced" : match ? "noPrice" : "notFound");
			if (edge) edgeOthers.set(key, others);
		};
		const known = (a, b) => edges.get(keyOf(a, b))?.price.amount ?? Infinity;
		const bestTotal = () => forwardPass(END, known).dist[END];
		const stationOf = (node) =>
			node === 0 ? origin : node === END ? destination : splitPoints[node - 1].station;

		/** Meldet den günstigsten bekannten Weg als Aufteilung, wenn er aus mehreren Tickets besteht. */
		const pathOption = () => {
			const path = cheapestPath(END, known);
			if (!path || path.nodes.length < 3) return null;
			const chain = path.nodes.slice(1).map((node, i) => edges.get(keyOf(path.nodes[i], node)));
			const stations = path.nodes.slice(1, -1).map((node) => splitPoints[node - 1].station);
			return chainOption(chain, stations, originalPrice);
		};

		// ---- Schätzung für noch ungefragte Teilstücke
		const startAt = Date.parse(original.legs[0].departure);
		const span = Math.max(1, Date.parse(original.legs.at(-1).arrival) - startAt);
		const timeOf = (node) =>
			node === 0 ? startAt : node === END ? startAt + span : Date.parse(splitPoints[node - 1].arrival);
		const share = (a, b) => Math.max(0.02, (timeOf(b) - timeOf(a)) / span);
		// Maßstab: der Gesamtpreis; fehlt er, der Schnitt der bekannten Tickets.
		const scale = () => {
			if (originalPrice.amount !== null) return originalPrice.amount;
			let amount = 0;
			let part = 0;
			for (const [key, edge] of edges) {
				if (!edge) continue;
				const [a, b] = key.split("-").map(Number);
				amount += edge.price.amount;
				part += share(a, b);
			}
			return part > 0 ? amount / part : 0;
		};
		const strength = (node) => {
			if (node === 0 || node === END) return 0;
			const point = splitPoints[node - 1];
			if (point.transfer || point.ticketBorder || isBorderStation(point.station)) return 1;
			return isMajorHub(point.station) ? 0.5 : 0;
		};
		const unknown = (a, b) => !edges.has(keyOf(a, b)) && edgeSpec(a, b) !== null;
		const priorKey = (a, b) => `${stationOf(a).extId}-${stationOf(b).extId}`;
		/** Gelernter Preis je Zeitanteil (r) und wie stark er schwankte (s); null, wenn unbekannt. */
		const prior = (a, b) => {
			const value = priors?.[priorKey(a, b)];
			if (typeof value === "number") return { r: value, s: 0 };
			return value && typeof value.r === "number" ? { r: value.r, s: value.s ?? 0 } : null;
		};
		// Ab dieser möglichen Verbesserung lohnt eine weitere Anfrage noch.
		const margin = Math.max(0.005, stopGain);

		/**
		 * Die Kante, die als Nächstes gefragt wird, oder null. Für jede ungefragte Kante gibt es:
		 * - eine sichere Untergrenze für den günstigsten Weg über sie (Ungefragtes zählt 0 €).
		 *   Liegt sie nicht unter der besten bekannten Lösung, kann die Kante nichts verbessern.
		 * - eine vorsichtige Schätzung desselben Wegs. Nur wenn sie um mehr als `margin` unter
		 *   der besten Lösung liegt, wird gefragt.
		 * - eine Schätzung aus früher gesehenen Preisen (priors). Sie bestimmt nur die
		 *   Reihenfolge und darf höchstens vorsichtiger machen, nie eine Anfrage verhindern.
		 * open: Kanten, die das Ergebnis noch verbessern könnten. promising: davon lohnend.
		 */
		const choose = () => {
			const best = bestTotal();
			const unit = scale();
			// Ein Teil-Ticket kostet selten weniger als die Hälfte seines Anteils nach Fahrzeit,
			// dazu ein fester Sockel je Ticket – so gewinnen bei Gleichstand weniger Tickets.
			// An Umsteige-, Grenz- und Knotenbahnhöfen ändern sich Preise am ehesten.
			const cautious = (a, b) =>
				unit * (0.5 * share(a, b) + 0.05) * (1 - 0.1 * Math.max(strength(a), strength(b)));
			const learned = (a, b) => {
				const ratio = prior(a, b)?.r;
				return typeof ratio === "number" && ratio > 0 ? unit * share(a, b) * ratio : cautious(a, b);
			};
			const gate = (a, b) => Math.min(cautious(a, b), learned(a, b));
			const passes = (cost) => {
				const value = (a, b) => (unknown(a, b) ? cost(a, b) : known(a, b));
				return { from: forwardPass(END, value).dist, to: backwardPass(END, value) };
			};
			const low = passes(() => 0);
			const safe = passes(gate);
			const order = passes(learned);

			let pick = null;
			let open = 0;
			let promising = 0;
			for (let a = 0; a < END; a++) {
				for (let b = a + 1; b <= END; b++) {
					if (!unknown(a, b)) continue;
					if (low.from[a] + low.to[b] >= best - 0.005) continue; // kann nichts mehr verbessern
					open++;
					if (safe.from[a] + gate(a, b) + safe.to[b] >= best - margin) continue;
					promising++;
					const rank = order.from[a] + learned(a, b) + order.to[b];
					if (!pick || rank < pick.rank) pick = { a, b, rank };
				}
			}
			return { pick, open, promising };
		};

		// Der Rahmen: je Teilungsbahnhof zwei Teilstrecken, dazu maxCombos für Ketten aus drei
		// und mehr Tickets. Ohne Netz (offline) zählt nur, was schon da ist.
		const budget = offline ? Infinity : 2 * count + Math.max(0, maxCombos);
		let step = 0;
		/** Eine Teilstrecke abfragen. Antwort: false, wenn die Suche enden muss. */
		const ask = async (a, b, remaining) => {
			onProgress({
				phase: "search",
				checked: step,
				total: step + Math.max(1, remaining),
				points: count,
				edge: [a, b],
				stations: [stationOf(a).name, stationOf(b).name],
				original,
				originalPrice,
			});
			const before = bestTotal();
			step++;
			try {
				await askEdge(a, b);
			} catch (error) {
				if (error instanceof BlockedError || error instanceof CancelledError) {
					stopped = error;
					return false;
				}
				stats.failed++;
				if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
					stopped = new BlockedError(
						`Mehrere Anfragen hintereinander sind fehlgeschlagen (${error?.message ?? "unbekannter Fehler"}) Die Suche wurde gestoppt.`
					);
					return false;
				}
				return true;
			}
			consecutiveFailures = 0;
			if (bestTotal() < before - 0.005) {
				const option = pathOption();
				// Sofort melden, damit die Oberfläche Treffer schon während der Suche zeigt.
				if (option) onProgress({ phase: "found", option });
			}
			return true;
		};

		// Zuerst die Aufteilungen in zwei Tickets – die aussichtsreichsten Bahnhöfe zuerst, denn
		// ein früher guter Fund erspart bei den übrigen das zweite Ticket. Eine Messung mit
		// vielen Preisgefügen (test/search-bench.js) zeigt: Diese feste erste Phase findet mehr
		// als eine Suche, die von Anfang an nur nach Schätzung fragt.
		const firstOrder = (node) => {
			// Früher günstig gesehene Bahnhöfe zuerst, dann Umsteige-, Grenz- und Knotenbahnhöfe.
			// Schwankt ein Preis stark, zählt er vorsichtiger: verlässliche Treffer kommen zuerst.
			const seen = [prior(0, node), prior(node, END)]
				.filter(Boolean)
				.map((entry) => entry.r + spreadWeight * entry.s);
			const learnedRank = seen.length ? Math.min(...seen) : 1;
			const border = node !== 0 && node !== END && splitPoints[node - 1].ticketBorder;
			return learnedRank - 0.3 * strength(node) - (border ? 2 : 0);
		};
		const nodes = splitPoints
			.map((_, index) => index + 1)
			.sort((a, b) => firstOrder(a) - firstOrder(b) || a - b);
		// Vorab aus dem Gedächtnis: Was bahn.de dem Addon oder der Seite schon geliefert hat,
		// steht ohne Anfrage fest. Je mehr Preise bekannt sind, desto mehr Anfragen entfallen.
		if (!offline && api.peekDay) {
			for (let a = 0; a < END; a++) {
				for (let b = a + 1; b <= END; b++) {
					if (!unknown(a, b)) continue;
					if (signal?.aborted) break;
					const spec = edgeSpec(a, b);
					let response = null;
					try {
						response = await api.peekDay(buildSearchBody(spec.from, spec.to, spec.expected.departure, opts));
					} catch {
						// Das Gedächtnis ist nur eine Abkürzung: Fehlt es, wird normal gefragt.
					}
					if (!response) continue;
					const journeys = (response.verbindungen ?? []).map(normalizeJourney);
					const match = findMatchingJourney(journeys, spec.expected);
					const edge = priced(match);
					if (!edge) continue; // nichts Sicheres bekannt: bleibt ungefragt
					const key = keyOf(a, b);
					edges.set(key, edge);
					edgeState.set(key, "priced");
					edgeOthers.set(key, journeys.filter((journey) => journey !== match));
					reused.add(key);
				}
			}
			if (reused.size > 0) {
				const option = pathOption();
				if (option && option.total < (originalPrice.amount ?? Infinity) - 0.005) onProgress({ phase: "found", option });
			}
		}

		let running = true;
		// "Früher beenden" (stopGain > 0) gilt auch hier: Ist ein Ticket bekannt, entfällt die
		// Anfrage für das andere, wenn es dafür unwahrscheinlich billig sein müsste – weniger als
		// 30 % seines Anteils nach Fahrzeit plus 3 % des Gesamtpreises. An Umsteige- und
		// Grenzbahnhöfen gilt das nicht: Dort sind solche Preise üblich. Gemessen mit
		// test/search-bench.js: bis zu einem Drittel weniger Anfragen, kein Fund weniger.
		const unlikely = (node, a, b) =>
			stopGain > 0 && strength(node) < 1 ? 0.6 * scale() * (0.5 * share(a, b) + 0.05) : 0;
		for (const [index, node] of nodes.entries()) {
			const left = 2 * (nodes.length - index);
			// Welches der beiden Tickets zuerst? Das schon bekannte; sonst das längere, denn es
			// ist meist das teurere: Kostet es allein so viel wie die beste Lösung, entfällt die
			// Anfrage für das andere. Bei drei und mehr Tickets bleibt es beim ersten zuerst,
			// weil die zweite Phase die Tickets ab dem Start am häufigsten braucht.
			const headFirst = !unknown(0, node) || (unknown(node, END) && (multi || share(0, node) >= share(node, END)));
			const [first, second] = headFirst ? [[0, node], [node, END]] : [[node, END], [0, node]];
			if (unknown(...first)) running = await ask(...first, left);
			if (!running) break;
			if (!unknown(...second)) continue;
			// Das andere Ticket lohnt nur, wenn das erste allein noch unter der besten Lösung liegt.
			// Wird es später für eine Kette aus drei Tickets gebraucht, holt die zweite Phase es nach.
			if (known(...first) + unlikely(node, ...second) < bestTotal() - margin) {
				running = await ask(...second, left - 1);
				if (!running) break;
			} else if (Number.isFinite(known(...first))) {
				spared++;
			}
		}

		// Danach gezielt weitere Teilstücke, solange sie das Ergebnis verbessern können.
		while (running && multi && step < budget) {
			const { pick, promising } = choose();
			if (!pick) break;
			running = await ask(pick.a, pick.b, Math.min(budget - step, promising));
		}
		if (!stopped) {
			const { open } = choose();
			stats.proven = open === 0;
			// Drei und mehr Tickets wurden ausgelassen, könnten aber noch etwas bringen.
			stats.multiOpen = !multi && open > 0;
		}

		// Ergebnis: der günstigste Weg, dazu jede günstigere Aufteilung in zwei Tickets.
		const seen = new Set();
		const add = (option) => {
			const key = option?.stations.map((station) => station.extId ?? station.name).join(">");
			if (!option || seen.has(key)) return;
			seen.add(key);
			options.push(option);
		};
		add(pathOption());
		for (let node = 1; node <= count; node++) {
			const head = edges.get(keyOf(0, node));
			const tail = edges.get(keyOf(node, END));
			if (head && tail) add(chainOption([head, tail], [splitPoints[node - 1].station], originalPrice));
		}
		options.sort((a, b) => a.total - b.total);

		// Zählung je Bahnhof: Gab es für ihn mindestens ein Teil-Ticket mit Preis?
		for (let node = 1; node <= count; node++) {
			const states = [];
			for (const [key, state] of edgeState) {
				if (key.split("-").map(Number).includes(node)) states.push(state);
			}
			if (states.includes("priced")) stats.checked++;
			else if (states.includes("noPrice")) stats.noPrice++;
			else if (states.includes("notFound")) stats.notFound++;
		}
		stats.asked = asked;
		stats.answered = [...edgeState].filter(([key, state]) => state === "priced" && !reused.has(key)).length;
		stats.reused = reused.size;
		stats.spared = spared;
		// Teilstücke zwischen zwei Teilungsbahnhöfen: Die gibt es nur für drei und mehr Tickets.
		stats.combos = [...edgeState.keys()].filter((key) => {
			const [a, b] = key.split("-").map(Number);
			return a !== 0 && b !== END;
		}).length;
		const bestPath = cheapestPath(END, known);
		stats.used = bestPath && bestPath.nodes.length > 2 ? bestPath.nodes.length - 1 : 0;

		// Was die Preise über die Schätzung lehren: Preis je Zeitanteil, je Bahnhofspaar.
		const observations = [];
		if (originalPrice.amount) {
			for (const [key, edge] of edges) {
				const [a, b] = key.split("-").map(Number);
				// Mit Deutschlandticket abgedeckte Strecken sagen nichts über Preise aus.
				if (!edge || (a === 0 && b === END) || free.has(key)) continue;
				observations.push({
					key: priorKey(a, b),
					ratio: edge.price.amount / (originalPrice.amount * share(a, b)),
				});
			}
		}

		const alternatives = offline
			? []
			: otherTrainOptions({
					count, END, edges, edgeOthers, keyOf, splitPoints, original, originalPrice, priced,
					best: bestTotal(),
				});

		return { original, originalPrice, options, alternatives, observations, stats, stopped };
	}

	// Ein anderer Zug auf einem Teilstück: höchstens so viel früher los bzw. später da.
	const OTHER_TRAIN_WINDOW_MS = 90 * 60_000;
	// Zeit zum Umsteigen zwischen den beiden Zügen.
	const OTHER_TRAIN_TRANSFER_MS = 10 * 60_000;
	// So viel muss der andere Zug gegenüber der besten Lösung mit denselben Zügen sparen.
	const OTHER_TRAIN_MIN_GAIN = 3;

	// So viele Kombinationen gehen höchstens an die Oberfläche.
	const MAX_TRAIN_COMBOS = 6;

	/**
	 * Kombiniert je Teilungsbahnhof alle Züge, die bahn.de für die beiden Teilstrecken schon
	 * geliefert hat – nicht nur die der gewählten Fahrt. Es kann also der erste, der zweite
	 * oder es können beide Züge andere sein. Kostet keine Anfrage: Die Züge standen in
	 * denselben Antworten wie die gesuchten.
	 *
	 * Bedingungen: genug Zeit zum Umsteigen, Abfahrt und Ankunft höchstens anderthalb Stunden
	 * neben der gewählten Fahrt, und mindestens 3 € günstiger als die beste Lösung mit
	 * denselben Zügen – oder schneller bzw. gleich schnell und nicht teurer. Wechselt der Zug,
	 * ist das ein Umstieg mit getrennten Tickets; deshalb stehen sie getrennt von den Aufteilungen.
	 */
	function otherTrainOptions({
		count, END, edges, edgeOthers, keyOf, splitPoints, original, originalPrice, priced, best,
	}) {
		const found = [];
		const departure = Date.parse(original.legs[0].departure);
		const arrival = Date.parse(original.legs.at(-1).arrival);
		const startOf = (journey) => Date.parse(journey.legs[0]?.departure);
		const endOf = (journey) => Date.parse(journey.legs.at(-1)?.arrival);

		for (let node = 1; node <= count; node++) {
			const point = splitPoints[node - 1];
			// Bahnhofswechsel (Ankunft und Weiterfahrt an verschiedenen Bahnhöfen): zu unübersichtlich für einen Tipp.
			if (point.secondOrigin && point.secondOrigin.extId !== point.station.extId) continue;
			const head = edges.get(keyOf(0, node));
			const tail = edges.get(keyOf(node, END));

			const heads = (edgeOthers.get(keyOf(0, node)) ?? [])
				.filter(
					(journey) =>
						journey.legs.at(-1)?.to.extId === point.station.extId &&
						startOf(journey) >= departure - OTHER_TRAIN_WINDOW_MS
				)
				.map(priced)
				.filter(Boolean)
				.map((edge) => ({ edge, other: true }));
			const tails = (edgeOthers.get(keyOf(node, END)) ?? [])
				.filter(
					(journey) =>
						journey.legs[0]?.from.extId === point.station.extId &&
						endOf(journey) <= arrival + OTHER_TRAIN_WINDOW_MS
				)
				.map(priced)
				.filter(Boolean)
				.map((edge) => ({ edge, other: true }));
			if (head) heads.push({ edge: head, other: false });
			if (tail) tails.push({ edge: tail, other: false });

			for (const first of heads) {
				for (const second of tails) {
					if (!first.other && !second.other) continue; // dieselben Züge: steht schon bei den Aufteilungen
					const arrives = endOf(first.edge.journey);
					const leaves = startOf(second.edge.journey);
					// Derselbe Zug auf beiden Tickets: sitzen bleiben. Sonst Zeit zum Umsteigen.
					const sameTrain = first.edge.journey.legs.at(-1).name === second.edge.journey.legs[0].name;
					if (leaves - arrives < (sameTrain ? 0 : OTHER_TRAIN_TRANSFER_MS)) continue;
					const option = chainOption([first.edge, second.edge], [point.station], originalPrice);
					if (!option) continue;
					const minutes = (endOf(second.edge.journey) - startOf(first.edge.journey)) / 60000;
					const faster = minutes <= (arrival - departure) / 60000 - 10;
					// Lohnt nur, wenn es klar günstiger ist – oder schneller und dabei nicht teurer.
					const cheaper = option.total <= best - OTHER_TRAIN_MIN_GAIN + 0.005;
					if (!cheaper && !(faster && option.total <= best + 0.005)) continue;
					found.push({
						...option,
						otherTrain: {
							part: first.other && second.other ? "both" : first.other ? "first" : "last",
							station: point.station,
							departure: first.edge.journey.legs[0].departure,
							arrival: second.edge.journey.legs.at(-1).arrival,
							gain: best === Infinity ? null : best - option.total,
						},
					});
				}
			}
		}
		// Gleiche Züge über verschiedene Teilungsbahnhöfe: nur die günstigste Fassung behalten.
		const seen = new Set();
		return found
			.sort((a, b) => a.total - b.total)
			.filter((option) => {
				const key = option.segments
					.map((segment) => `${segment.legs.map((leg) => leg.name).join("+")}@${segment.legs[0].departure}`)
					.join(">");
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			})
			.slice(0, MAX_TRAIN_COMBOS);
	}

	function chainOption(edges, stations, originalPrice) {
		const total = edges.reduce((sum, edge) => sum + edge.price.amount, 0);
		if (originalPrice.amount !== null && total >= originalPrice.amount - 0.005) return null;
		return {
			station: stations[0],
			stations,
			segments: edges.map((edge) => edge.journey),
			prices: edges.map((edge) => edge.price),
			total,
			savings: originalPrice.amount === null ? null : originalPrice.amount - total,
		};
	}

	// Kürzeste Wege im Streckengraphen. Die Knoten liegen in Fahrtrichtung (0 … end), Kanten
	// gibt es nur nach vorn: Eine einfache Schleife genügt, es gibt keine Kreise.
	// cost(a, b) liefert den Preis der Kante oder Infinity.

	/** Günstigster Preis vom Start zu jedem Knoten, dazu der jeweilige Vorgänger. */
	function forwardPass(end, cost) {
		const dist = new Array(end + 1).fill(Infinity);
		const prev = new Array(end + 1).fill(-1);
		dist[0] = 0;
		for (let b = 1; b <= end; b++) {
			for (let a = 0; a < b; a++) {
				const total = dist[a] + cost(a, b);
				if (total < dist[b]) {
					dist[b] = total;
					prev[b] = a;
				}
			}
		}
		return { dist, prev };
	}

	/** Günstigster Preis von jedem Knoten zum Ziel. */
	function backwardPass(end, cost) {
		const dist = new Array(end + 1).fill(Infinity);
		dist[end] = 0;
		for (let a = end - 1; a >= 0; a--) {
			for (let b = a + 1; b <= end; b++) {
				const total = cost(a, b) + dist[b];
				if (total < dist[a]) dist[a] = total;
			}
		}
		return dist;
	}

	/** Günstigster Weg 0 → end: { total, nodes: [0, …, end] } oder null, wenn es keinen gibt. */
	function cheapestPath(end, cost) {
		const { dist, prev } = forwardPass(end, cost);
		if (dist[end] === Infinity) return null;
		const nodes = [end];
		while (nodes[0] !== 0) nodes.unshift(prev[nodes[0]]);
		return { total: dist[end], nodes };
	}

	// ------------------------------------------------------- Typische Verspätung

	/**
	 * Sucht einen Zug in der mitgelieferten Verspätungstabelle.
	 * table.trains: { "ICE1005": [Durchschnitt in Minuten, Anteil pünktlicher Halte in %] }
	 * Fernzüge stehen mit ihrer Nummer darin, Regionalzüge mit ihrer Linie ("RE1", "S3").
	 */
	function typicalDelay(table, trainName) {
		const key = String(trainName ?? "").replace(/\s+/g, "").toUpperCase();
		const entry = table?.trains?.[key];
		return entry ? { mean: entry[0], onTime: entry[1] } : null;
	}

	/** Kurzer Text für die Anzeige neben den Fahrzeiten. */
	function delayLabel(entry) {
		return entry.mean < 2 ? "meist pünktlich" : `⌀ +${entry.mean} Min Verspätung`;
	}

	// ----------------------------------------------------------- Anschlussrisiko

	// Ohne Eintrag in der Tabelle (Nahverkehr, seltene Züge): ein vorsichtiger Mittelwert.
	const DEFAULT_DELAY = { mean: 4, onTime: 82 };
	// So viele Minuten braucht der Wechsel zum nächsten Zug mindestens.
	const CHANGE_MINUTES = 3;

	/**
	 * Schätzt, wie oft ein Anschluss klappt (0 … 1). Grundlage: typische Verspätung des
	 * ankommenden Zuges – Durchschnitt und Anteil pünktlicher Halte (weniger als 6 Minuten).
	 * Für die verspäteten Fahrten gilt: je länger, desto seltener, passend zum Durchschnitt.
	 * Dass auch der Anschlusszug oft etwas später fährt, bleibt unberücksichtigt – die
	 * Schätzung ist also eher vorsichtig. Keine Vorhersage für den Reisetag.
	 */
	function transferOdds(transferMinutes, delay) {
		const { mean, onTime } = delay ?? DEFAULT_DELAY;
		const p = Math.min(0.99, Math.max(0.05, onTime / 100));
		const buffer = transferMinutes - CHANGE_MINUTES; // so viel Verspätung geht noch gut
		if (!Number.isFinite(buffer) || buffer < 0) return 0;
		if (buffer < 6) return p * Math.min(1, (buffer + 2) / 6);
		// Mittlere Verspätung der unpünktlichen Fahrten jenseits von 6 Minuten.
		const tail = Math.max(3, (mean - p * 1.5) / (1 - p) - 6);
		return 1 - (1 - p) * Math.exp(-(buffer - 6) / tail);
	}

	/**
	 * Alle Umstiege einer Aufteilung, an denen das Ticket wechselt UND der Zug: Nur dort hilft
	 * bei Verspätung kein Fahrgastrecht. odds: Chance, dass alle klappen (1 ohne solchen Umstieg).
	 */
	function optionRisk(option, table) {
		const changes = [];
		option.segments.forEach((segment, index) => {
			const next = option.segments[index + 1];
			const last = segment.legs.at(-1);
			const first = next?.legs[0];
			if (!first || last.name === first.name) return;
			const minutes = Math.round((Date.parse(first.departure) - Date.parse(last.arrival)) / 60000);
			const delay = typicalDelay(table, last.name);
			changes.push({
				station: option.stations[index],
				minutes,
				train: last.name,
				measured: Boolean(delay),
				odds: transferOdds(minutes, delay),
			});
		});
		return { changes, odds: changes.reduce((all, change) => all * change.odds, 1) };
	}

	// ------------------------------------------------- Günstig, sicher, schnell

	/** Reisedauer einer Aufteilung in Minuten, von der ersten Abfahrt bis zur letzten Ankunft. */
	function optionMinutes(option) {
		const from = Date.parse(option.segments[0].legs[0].departure);
		const to = Date.parse(option.segments.at(-1).legs.at(-1).arrival);
		return Math.round((to - from) / 60000);
	}

	/**
	 * Wählt aus allen Möglichkeiten die drei, zwischen denen sich jemand wirklich entscheidet:
	 * die günstigste, die sicherste (Anschluss klappt am häufigsten) und die schnellste.
	 * Die sicherste und die schnellste erscheinen nur, wenn sie sich spürbar unterscheiden:
	 * mindestens 10 Punkte sicherer (oder ganz ohne Anschlussrisiko) bzw. 10 Minuten schneller als die günstigste.
	 * Antwort: [{ kind: "cheapest" | "safest" | "fastest", option, odds, minutes }], günstigste zuerst.
	 */
	function pickChoices(candidates, table) {
		const rated = candidates
			.filter((option) => option && typeof option.total === "number")
			.map((option) => {
				const risk = optionRisk(option, table);
				return { option, odds: risk.odds, risky: risk.changes.length > 0, minutes: optionMinutes(option) };
			});
		if (rated.length === 0) return [];
		const by = (better) => rated.reduce((best, entry) => (better(entry, best) ? entry : best));
		const cheapest = by((a, b) => a.option.total < b.option.total - 0.005 || (Math.abs(a.option.total - b.option.total) <= 0.005 && a.odds > b.odds));
		const safest = by((a, b) => a.odds > b.odds + 0.005 || (Math.abs(a.odds - b.odds) <= 0.005 && a.option.total < b.option.total));
		const fastest = by((a, b) => a.minutes < b.minutes || (a.minutes === b.minutes && a.option.total < b.option.total));
		const choices = [{ kind: "cheapest", ...cheapest }];
		// Ganz ohne Anschlussrisiko ist ein Unterschied der Art, nicht nur des Grades: immer zeigen.
		const clearlySafer = safest.odds >= cheapest.odds + 0.1 || (cheapest.risky && !safest.risky);
		if (safest.option !== cheapest.option && clearlySafer) {
			choices.push({ kind: "safest", ...safest });
		}
		if (
			fastest.minutes <= cheapest.minutes - 10 &&
			!choices.some((choice) => choice.option === fastest.option)
		) {
			choices.push({ kind: "fastest", ...fastest });
		}
		return choices;
	}

	// ------------------------------------------------- Über das Ziel hinaus

	// So viele Halte hinter dem Ziel werden höchstens geprüft; je Halt bis zu zwei Anfragen.
	const BEYOND_MAX_STOPS = 2;
	const BEYOND_MIN_GAIN = 3;

	/**
	 * Prüft, ob ein Ticket mit demselben Zug über das Ziel hinaus weniger kostet als das Ticket
	 * bis zum Ziel. Man steigt dann am eigentlichen Ziel aus, der Rest verfällt.
	 *
	 * Kostet Anfragen (eine für den Laufweg des Zuges, dann je Halt eine bis zwei) und läuft
	 * deshalb nur auf ausdrücklichen Wunsch. api: { trainRun(journeyId), searchDay?, search }.
	 * original: die Fahrt (normalizeJourney). best: der günstigste bisher bekannte Preis für sie.
	 * Antwort: { options: [{ beyond, exitAt, journey, price, total, savings }], checked, reason }.
	 */
	async function analyzeBeyond({ original, opts, api, best, maxStops = BEYOND_MAX_STOPS }) {
		const lastLeg = original.legs.at(-1);
		const journeyId = lastLeg?.journeyId;
		if (!lastLeg || !journeyId || typeof best !== "number") return { options: [], checked: 0, reason: "unknown" };

		let run = null;
		try {
			run = await api.trainRun(journeyId);
		} catch (error) {
			// Kennt bahn.de den Laufweg nicht (z. B. 404), ist das kein Fehler der Suche.
			// Ablehnungen, Pausen und Netzfehler gehen dagegen weiter nach oben.
			const status = error?.status;
			const unknown = typeof status === "number" && status >= 400 && status < 500 && !BLOCKED_STATUS.includes(status);
			if (!unknown) throw error;
		}
		const halte = Array.isArray(run?.halte) ? run.halte : [];
		const at = halte.findIndex((halt) => toStation(halt).extId === lastLeg.to.extId);
		// Zug endet am Ziel oder der Laufweg fehlt: nichts zu prüfen.
		if (at < 0 || at === halte.length - 1) return { options: [], checked: 0, reason: at < 0 ? "unknown" : "ends" };

		// Die nächsten Halte hinter dem Ziel; große Bahnhöfe zuerst, dort ändern sich Preise am ehesten.
		const later = halte
			.slice(at + 1)
			.map((halt, index) => ({ station: toStation(halt), arrival: plannedTime(halt, "ankunft"), index }))
			.filter((stop) => stop.arrival)
			.sort(
				(a, b) =>
					Number(isMajorHub(b.station) || /Hbf/i.test(b.station.name)) -
						Number(isMajorHub(a.station) || /Hbf/i.test(a.station.name)) || a.index - b.index
			)
			.slice(0, Math.max(0, maxStops));

		const origin = original.legs[0].from;
		const options = [];
		let checked = 0;
		for (const stop of later) {
			const body = buildSearchBody(origin, stop.station, original.legs[0].departure, opts);
			const expected = {
				departure: original.legs[0].departure,
				arrival: stop.arrival,
				trains: original.legs.map(trainKey),
			};
			const read = (response) =>
				findMatchingJourney((response?.verbindungen ?? []).map(normalizeJourney), expected);
			let match = null;
			if (api.searchDay) {
				try {
					match = read(await api.searchDay(body));
				} catch (error) {
					if (BLOCKED_STATUS.includes(error?.status)) throw error;
				}
			}
			match ??= read(await api.search(body));
			checked++;
			const price = match ? effectivePrice(match, opts) : null;
			if (!price || price.amount === null) continue;
			if (price.amount > best - BEYOND_MIN_GAIN + 0.005) continue;
			options.push({
				beyond: stop.station,
				exitAt: lastLeg.to,
				journey: match,
				price,
				total: price.amount,
				savings: best - price.amount,
			});
		}
		options.sort((a, b) => a.total - b.total);
		return { options, checked, reason: options.length ? "found" : "none" };
	}

	// ---------------------------------------------------------- Buchungslinks

	/** Hängt an eine Ortszeit ohne Zeitzone die in Deutschland gültige Abweichung an. */
	function withBerlinOffset(localTime) {
		if (/(Z|[+-]\d{2}:\d{2})$/.test(localTime)) return localTime;
		const zone = new Intl.DateTimeFormat("en-US", {
			timeZone: "Europe/Berlin",
			timeZoneName: "longOffset",
		})
			.formatToParts(new Date(`${localTime}Z`))
			.find((part) => part.type === "timeZoneName").value;
		// "GMT+01:00" bzw. "GMT+02:00"; reines "GMT" käme nur außerhalb Mitteleuropas vor.
		return `${localTime}${zone.replace("GMT", "") || "+00:00"}`;
	}

	/**
	 * Anfrage, mit der bahn.de einen Link zu genau dieser Fahrt erzeugt (wie "Teilen").
	 * Ohne Fahrtkennung gibt es keinen solchen Link.
	 */
	function buildShareBody(journey) {
		if (!journey.recon || journey.legs.length === 0) return null;
		return {
			startOrt: journey.legs[0].from.name,
			zielOrt: journey.legs.at(-1).to.name,
			hinfahrtDatum: withBerlinOffset(journey.legs[0].departure),
			hinfahrtRecon: journey.recon,
		};
	}

	function bookingUrl(journey, opts) {
		const from = journey.legs[0].from;
		const to = journey.legs.at(-1).to;
		const klasse = opts.travelClass === 1 ? 1 : 2;
		const reisende =
			opts.bahnCard === 25
				? `13:17:KLASSE_${klasse}:1`
				: opts.bahnCard === 50
					? `13:23:KLASSE_${klasse}:1`
					: "13:16:KLASSENLOS:1";

		const parts = [
			"sts=true",
			`so=${encodeURIComponent(from.name)}`,
			`zo=${encodeURIComponent(to.name)}`,
			`kl=${klasse}`,
			`r=${reisende}`,
			`soid=${encodeURIComponent(from.id)}`,
			`zoid=${encodeURIComponent(to.id)}`,
			"sot=ST",
			"zot=ST",
			`soei=${from.extId}`,
			`zoei=${to.extId}`,
			`hd=${journey.legs[0].departure}`,
			"hza=D",
			"hz=%5B%5D",
			"ar=false",
			"s=false",
			"d=false",
			"vm=00,01,02,03,04,05,06,07,08,09",
			"fm=false",
			"bp=false",
			"dlt=false",
			`dltv=${Boolean(opts.deutschlandTicket)}`,
		];

		return `https://www.bahn.de/buchung/fahrplan/suche#${parts.join("&")}`;
	}

	const SplitCore = {
		BlockedError,
		CancelledError,
		parseVbid,
		parseSearchFromUrl,
		buildListBody,
		requestKey,
		parseBestPrices,
		slimVerbindung,
		buildReconBody,
		buildSearchBody,
		normalizeJourney,
		listTimes,
		findListTrip,
		extractSplitPoints,
		limitSplitPoints,
		isMajorHub,
		isBorderStation,
		cheapestPath,
		cheaperDepartures,
		findMatchingJourney,
		isLegCoveredByDeutschlandTicket,
		effectivePrice,
		analyze,
		bookingUrl,
		typicalDelay,
		delayLabel,
		transferOdds,
		optionRisk,
		optionMinutes,
		pickChoices,
		analyzeBeyond,
		buildShareBody,
		withBerlinOffset,
	};

	if (typeof module === "object" && module.exports) module.exports = SplitCore;
	else root.SplitCore = SplitCore;
})(typeof globalThis !== "undefined" ? globalThis : this);
