// SPDX-License-Identifier: AGPL-3.0-only
//
// Oberfläche von Gleisfuchs auf bahn.de. Die Anfragen gehen ausschließlich
// an bahn.de selbst (gleiche Herkunft wie die Seite), sonst nirgendwohin.

(() => {
	"use strict";

	if (window.top !== window || document.getElementById("split-ticket-host")) return;

	const Core = globalThis.SplitCore;
	const DEFAULT_SETTINGS = {
		bahnCard: "none",
		travelClass: "2",
		age: "",
		deutschlandTicket: false,
		showDelays: true,
		protect: true,
		updateCheck: true, // auf GitHub nach einer neueren Version sehen
		minSaving: "0", // "0" | "5" | "10" | "10%"
		requestGap: "3", // Sekunden zwischen zwei Anfragen: "1.5" | "3" | "5"
		stopGain: "1", // Suche endet, wenn höchstens noch so viele Euro zu holen sind: "0" | "1" | "2" | "5"
	};
	const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

	// --------------------------------------------------------------- bahn.de

	// Umgang mit bahn.de: so wenige Anfragen wie möglich – keine Bremsen, keine Pausen.
	// - Je Strecke holt EINE Anfrage alle Züge des Tages; sie gilt für jede weitere Fahrt.
	// - Was einmal geholt wurde, merkt sich das Addon eine Viertelstunde lang – auch über
	//   das Neuladen der Seite und über andere bahn.de-Tabs hinweg.
	// - Anfragen gehen nacheinander mit festem Abstand raus (Standard drei Sekunden, einstellbar).
	// - Lehnt bahn.de eine Anfrage ab, endet die laufende Prüfung. Ist die Schutzpause
	//   eingeschaltet (Standard), wartet das Addon danach so kurz wie nötig.
	// Das Addon verstellt oder verschleiert nichts.
	// Fester Abstand, kein Zufall. Bis die Einstellungen geladen sind, gilt der Standard.
	let minGapMs = Number(DEFAULT_SETTINGS.requestGap) * 1000;
	// Grobe Dauer je Anfrage, solange noch keine gemessen ist.
	const requestGuessMs = () => gapMs() + 400;
	// So viele Bahnhöfe prüft die Schnellprüfung bzw. die gründliche Prüfung höchstens.
	const QUICK_POINTS = 5;
	const THOROUGH_POINTS = 12;
	// Danach höchstens so viele Anfragen für Aufteilungen in drei und mehr Tickets.
	const QUICK_COMBOS = 4;
	const THOROUGH_COMBOS = 8;
	const BLOCKED_STATUS = [403, 429, 452];

	// Schutzpause: Solange bahn.de ablehnt, verlängert jede weitere Anfrage die Sperre.
	// Deshalb wartet das Addon nach einer Ablehnung – erst kurz, und nur wenn bahn.de danach
	// immer noch ablehnt, jeweils doppelt so lange. Eine erfolgreiche Anfrage setzt das zurück.
	// So ist die Pause nie länger, als bahn.de sie erzwingt. Abschaltbar in den Einstellungen.
	const PAUSE_STEPS_MIN = [5, 10, 20, 40];
	// gap: Faktor auf den Abstand zwischen Anfragen. Nach einer Ablehnung verdoppelt er sich
	// (höchstens ×4) und halbiert sich erst nach 20 erfolgreichen Anfragen wieder. Nie unter 1:
	// Der eingestellte Abstand ist die Untergrenze. ok: erfolgreiche Anfragen seither.
	const GAP_MAX = 4;
	const GAP_RELAX_AFTER = 20;
	const pause = { until: 0, level: 0, gap: 1, ok: 0 }; // gilt für alle bahn.de-Tabs gemeinsam
	const gapMs = () => minGapMs * Math.min(GAP_MAX, Math.max(1, Number(pause.gap) || 1));
	let protect = true;

	chrome.storage.local.get("pause").then(({ pause: saved }) => {
		if (saved) Object.assign(pause, saved);
		// Zeigt bahn.de seine Seite "Fehler beim Zugriff", ist dieser Browser gerade gesperrt.
		// Dann fragt das Addon eine Weile gar nichts – jede Anfrage könnte die Sperre verlängern.
		if (location.pathname.startsWith("/kontakt/access-error") && Date.now() >= pause.until) {
			const minutes = PAUSE_STEPS_MIN[Math.min(pause.level + 1, PAUSE_STEPS_MIN.length - 1)];
			pause.until = Date.now() + minutes * 60_000;
			pause.level += 1;
			savePause();
		}
	});
	chrome.storage.onChanged?.addListener((changes) => {
		if (changes.pause?.newValue) Object.assign(pause, changes.pause.newValue);
	});
	const savePause = () => chrome.storage.local.set({ pause });

	const clock = (ms) =>
		new Date(ms).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });

	let lastRequestAt = 0;
	let gate = Promise.resolve();
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	// Die Seite geht vor: Lädt bahn.de gerade selbst etwas (der Mensch sucht, blättert, bucht),
	// wartet das Addon, bis das fertig ist, und hält danach denselben Abstand ein.
	let pageBusy = 0;
	let pageActiveAt = 0;
	window.addEventListener("message", (event) => {
		const data = event.data;
		if (event.source !== window || event.origin !== location.origin) return;
		if (data?.source !== "split-ticket-bridge" || data.type !== "activity") return;
		pageBusy = Math.max(0, pageBusy + (data.busy ? 1 : -1));
		pageActiveAt = Date.now();
	});
	const PAGE_WAIT_MAX_MS = 15_000; // hängt eine Anfrage der Seite, nicht ewig warten

	// Hat bahn.de gerade technische Probleme (Fehler 5xx, keine Antwort), fragt das Addon
	// nach drei Fehlschlägen in Folge zwei Minuten lang gar nicht – statt weiter zu drängeln.
	const TROUBLE_LIMIT = 3;
	const TROUBLE_WAIT_MS = 2 * 60_000;
	const trouble = { count: 0, until: 0 };
	function noteTrouble() {
		trouble.count += 1;
		if (trouble.count >= TROUBLE_LIMIT) {
			trouble.count = 0;
			trouble.until = Date.now() + TROUBLE_WAIT_MS;
		}
	}

	/** Letzte Anfrage des Addons in irgendeinem bahn.de-Tab (aus dem gemeinsamen Protokoll). */
	async function lastSharedRequest() {
		try {
			const log = (await chrome.storage.local.get(LOG_KEY))?.[LOG_KEY] ?? [];
			return Math.max(0, ...log.filter((at) => typeof at === "number"));
		} catch {
			return 0;
		}
	}

	/** Wartet, bis die Seite fertig ist und der Abstand eingehalten ist – über alle Tabs. */
	async function politeTurn() {
		const started = Date.now();
		for (let round = 0; round < 8; round += 1) {
			while (pageBusy > 0 && Date.now() - started < PAGE_WAIT_MAX_MS) await sleep(250);
			const last = Math.max(lastRequestAt, pageActiveAt, await lastSharedRequest());
			const wait = last + gapMs() - Date.now();
			if (wait <= 0 && pageBusy === 0) return;
			if (wait > 0) await sleep(wait);
			else if (Date.now() - started >= PAGE_WAIT_MAX_MS) return;
		}
	}

	// Eigene Obergrenze: höchstens so viele Anfragen in diesem Zeitraum, über alle bahn.de-Tabs.
	// Ist sie erreicht, wartet das Addon, statt bahn.de in eine Sperre zu treiben.
	const LIMIT_COUNT = 40;
	const LIMIT_ROOM = 8; // so viele Anfragen müssen wieder frei sein, bevor es weitergeht
	const LIMIT_WINDOW_MS = 10 * 60_000;
	const LOG_KEY = "requestLog";

	/** Prüft die Obergrenze und trägt die Anfrage ein. Wirft, wenn sie erreicht ist. */
	async function countRequest() {
		const now = Date.now();
		let log = [];
		try {
			log = (await chrome.storage.local.get(LOG_KEY))?.[LOG_KEY] ?? [];
		} catch {}
		log = log.filter((at) => typeof at === "number" && now - at < LIMIT_WINDOW_MS);
		if (log.length >= LIMIT_COUNT) {
			// Weiter erst, wenn wieder Platz für eine kurze Suche ist – nicht für eine einzelne Anfrage.
			const sorted = [...log].sort((a, b) => a - b);
			const freeAt = sorted[Math.min(sorted.length - 1, sorted.length - LIMIT_COUNT + LIMIT_ROOM - 1)] + LIMIT_WINDOW_MS;
			throw guardError(
				"limit",
				"Eigene Obergrenze erreicht",
				`Höchstens ${LIMIT_COUNT} Anfragen in 10 Minuten, damit bahn.de nicht sperrt. Weiter geht es um ${clock(freeAt)} Uhr.`,
				freeAt
			);
		}
		log.push(now);
		Promise.resolve(chrome.storage.local.set({ [LOG_KEY]: log })).catch(() => {});
	}

	/** kind: "paused" | "blocked" (Pause beginnt) | "blocked-off" (Schutzpause aus) | "limit" (eigene Obergrenze) | "unavailable" (Störung bei bahn.de) */
	function guardError(kind, title, detail, until = 0) {
		// status 429 lässt die Suche sofort anhalten, statt weiter anzufragen.
		return Object.assign(new Error(`${title}. ${detail}`), {
			status: 429,
			guard: true,
			kind,
			title,
			detail,
			until, // ab wann es weitergehen darf (0: unbekannt)
		});
	}

	const guardOf = (error) => (error?.guard ? error : error?.cause?.guard ? error.cause : null);

	/** Reiht die Anfrage ein: eine nach der anderen, mit Mindestabstand. */
	function request(path, body) {
		const turn = gate.then(async () => {
			await politeTurn();
			if (Date.now() < trouble.until) {
				throw guardError(
					"unavailable",
					"bahn.de hat gerade Probleme",
					`Das Addon fragt erst um ${clock(trouble.until)} Uhr wieder.`,
					trouble.until
				);
			}
			if (protect && Date.now() < pause.until) {
				throw guardError("paused", "Schutzpause läuft", `Weiter geht es um ${clock(pause.until)} Uhr.`, pause.until);
			}
			await countRequest();
			lastRequestAt = Date.now();
			return send(path, body);
		});
		gate = turn.catch(() => {});
		return turn;
	}

	async function send(path, body) {
		// Ohne Netz gar nicht erst losschicken.
		if (navigator.onLine === false) {
			throw new Error("Keine Internetverbindung. Bitte prüfe dein Netz.");
		}
		let response;
		try {
			response = await fetchWithTimeout(path, body);
		} catch (error) {
			noteTrouble();
			throw new Error(
				error?.name === "TimeoutError"
					? "bahn.de antwortet nicht (Zeitüberschreitung)."
					: "Keine Verbindung zu bahn.de. Bitte prüfe deine Internetverbindung."
			);
		}
		return readResponse(path, response);
	}

	const REQUEST_TIMEOUT_MS = 20_000;

	function fetchWithTimeout(path, body) {
		return fetch(`${location.origin}${path}`, {
			method: body ? "POST" : "GET",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			credentials: "same-origin",
			headers: {
				Accept: "application/json",
				...(body && { "Content-Type": "application/json; charset=utf-8" }),
			},
			body: body && JSON.stringify(body),
		});
	}

	/**
	 * Wartezeit aus dem Kopf "Retry-After": Sekunden oder ein Zeitpunkt. Null, wenn er fehlt
	 * oder unbrauchbar ist. Mindestens eine Minute, höchstens zwei Stunden.
	 */
	function retryAfterMs(value) {
		if (typeof value !== "string" || !value.trim()) return null;
		const seconds = Number(value.trim());
		const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
		if (!Number.isFinite(ms) || ms <= 0) return null;
		return Math.min(2 * 3600_000, Math.max(60_000, ms));
	}

	// Sperrt bahn.de den Browser ganz, kommt kein 429, sondern eine Umleitung auf diese Fehlerseite.
	const ACCESS_ERROR_PATH = "/kontakt/access-error";
	const isBlocked = (response) =>
		BLOCKED_STATUS.includes(response.status) ||
		(typeof response.url === "string" && response.url.includes(ACCESS_ERROR_PATH));

	async function readResponse(path, response) {
		if (isBlocked(response)) {
			if (!protect) {
				throw guardError(
					"blocked-off",
					"bahn.de lehnt gerade ab",
					"Die Schutzpause ist aus. Jeder weitere Versuch kann die Sperre verlängern."
				);
			}
			// Sagt bahn.de, wie lange zu warten ist, gilt genau das. Sonst die eigene Stufe.
			const asked = retryAfterMs(response.headers?.get?.("Retry-After"));
			const waitMs =
				asked ?? PAUSE_STEPS_MIN[Math.min(pause.level, PAUSE_STEPS_MIN.length - 1)] * 60_000;
			const minutes = Math.max(1, Math.ceil(waitMs / 60_000));
			pause.until = Date.now() + waitMs;
			pause.level += 1;
			// bahn.de signalisiert Druck: danach mit größerem Abstand weiterfragen.
			pause.gap = Math.min(GAP_MAX, (Number(pause.gap) || 1) * 2);
			pause.ok = 0;
			savePause();
			throw guardError(
				"blocked",
				"bahn.de lehnt gerade ab",
				asked === null
					? `Das Addon wartet ${minutes} Minuten und versucht es dann von selbst wieder.`
					: `bahn.de bittet um ${minutes === 1 ? "eine Minute" : `${minutes} Minuten`} Pause. Das Addon wartet so lange und versucht es dann von selbst wieder.`,
				pause.until
			);
		}

		if (response.status >= 500) noteTrouble();
		if (!response.ok) {
			const error = new Error(
				`Fehler ${response.status} bei ${path.split("/").slice(0, 5).join("/")}.`
			);
			error.status = response.status;
			throw error;
		}
		trouble.count = 0;
		// bahn.de antwortet wieder: die nächste Pause beginnt wieder bei der kürzesten Stufe.
		if (pause.level > 0) {
			pause.level = 0;
			pause.until = 0;
			savePause();
		}
		// Der Abstand wird erst nach vielen erfolgreichen Anfragen wieder kleiner.
		if ((Number(pause.gap) || 1) > 1) {
			pause.ok = (Number(pause.ok) || 0) + 1;
			if (pause.ok >= GAP_RELAX_AFTER) {
				pause.gap = Math.max(1, pause.gap / 2);
				pause.ok = 0;
			}
			savePause();
		}
		try {
			return await response.json();
		} catch {
			throw new Error("bahn.de hat eine unlesbare Antwort geschickt.");
		}
	}

	const CACHE_MS = 15 * 60_000;
	// Zuglisten eines Tages auf einer Teilstrecke: eine Stunde. Den echten Preis zeigt bahn.de
	// beim Buchen ohnehin noch einmal; dafür kosten weitere Fahrten meist keine Anfrage.
	const DAY_CACHE_MS = 60 * 60_000;
	const MAX_STORED_DAYS = 24;
	const searchCache = new Map();
	const shareCache = new Map();

	// Tagesabfragen: im Arbeitsspeicher und zusätzlich im Speicher der Erweiterung, damit
	// ein Neuladen der Seite oder ein zweiter bahn.de-Tab nichts erneut abfragen muss.
	const dayCache = new Map(); // Schlüssel → { at, pending }
	const dayStore = new Map(); // Schlüssel → { at, slots } (fertig geladen, zum Speichern)
	let persistTimer = 0;

	const cacheReady = chrome.storage.local
		.get("dayCache")
		.then(({ dayCache: saved }) => {
			for (const [key, entry] of Object.entries(saved ?? {})) {
				if (Date.now() - entry.at >= DAY_CACHE_MS || dayCache.has(key)) continue;
				dayStore.set(key, entry);
				dayCache.set(key, { at: entry.at, pending: Promise.resolve(entry.slots) });
			}
		})
		.catch(() => {});

	function persistDays() {
		clearTimeout(persistTimer);
		// Mehrere Antworten kurz hintereinander: nur einmal schreiben.
		persistTimer = setTimeout(() => {
			const fresh = [...dayStore]
				.filter(([, entry]) => Date.now() - entry.at < DAY_CACHE_MS)
				.sort((a, b) => b[1].at - a[1].at)
				.slice(0, MAX_STORED_DAYS);
			// Passt es nicht in den Speicher, bleibt es eben beim Merken bis zum Neuladen.
			Promise.resolve(chrome.storage.local.set({ dayCache: Object.fromEntries(fresh) })).catch(
				() => {}
			);
		}, 1500);
	}

	/**
	 * Alle Züge eines Tages auf einer Strecke, gegliedert nach Tageszeit. Die Uhrzeit gehört
	 * nicht zum Schlüssel: bahn.de liefert unabhängig davon den ganzen Tag.
	 */
	const toSlots = (response) =>
		Core.parseBestPrices(response).map((slot) => ({
			from: slot.from,
			to: slot.to,
			verbindungen: slot.verbindungen.map(Core.slimVerbindung),
		}));

	async function daySlots(body) {
		await pageReplayed;
		const key = Core.requestKey(body);
		const cached = dayCache.get(key);
		if (cached && Date.now() - cached.at < DAY_CACHE_MS) return cached.pending;

		const at = Date.now();
		const pending = request("/web/api/angebote/tagesbestpreis", body).then(toSlots);
		dayCache.set(key, { at, pending });
		pending.then(
			(slots) => {
				dayStore.set(key, { at, slots });
				persistDays();
			},
			() => dayCache.delete(key)
		);
		return pending;
	}

	/** Was für diese Tagesabfrage schon da ist – ohne eine Anfrage zu stellen. Sonst null. */
	async function peekDay(body) {
		const found = [];
		const cached = dayCache.get(Core.requestKey(body));
		if (cached && Date.now() - cached.at < DAY_CACHE_MS) {
			try {
				found.push(...(await cached.pending).flatMap((slot) => slot.verbindungen));
			} catch {
				// Die Tagesabfrage ist gescheitert: dann zählt nur das Gedächtnis unten.
			}
		}
		found.push(...poolTrips(body));
		return found.length ? { verbindungen: found } : null;
	}

	// ------------------------------------------------ Gedächtnis je Teilstrecke
	// Jede Fahrt mit Preis, die irgendeine Antwort von bahn.de enthielt – auf eine Anfrage des
	// Addons oder auf eine der Seite selbst (mitgelesen) –, eine Stunde lang. Abgelegt nach
	// Start, Ziel, Reisetag, Klasse und Reisenden. Braucht die Suche später genau diese Fahrt
	// (dieselben Züge, dieselben Zeiten), steht ihr Preis schon da: Die Anfrage entfällt.
	// Bleibt über Neuladen und andere bahn.de-Tabs erhalten.
	const POOL_KEY = "tripPool";
	const MAX_POOL_ROUTES = 60;
	const MAX_POOL_TRIPS = 40; // je Strecke und Tag
	const tripPool = new Map(); // Schlüssel → Map(Fahrt → { at, raw })
	let poolTimer = 0;

	/** Schlüssel einer Strecke: Bahnhöfe, Tag und alles, was den Preis bestimmt. */
	function poolKey(body, from, to, day) {
		let key;
		try {
			key = JSON.parse(Core.requestKey({ ...body, abfahrtsHalt: from, ankunftsHalt: to }));
		} catch {
			return null;
		}
		if (!key.from || !key.to || !day) return null;
		return JSON.stringify([key.from, key.to, day, key.klasse, key.reisende, key.deutschlandTicket]);
	}

	const tripId = (raw) =>
		(raw.verbindungsAbschnitte ?? [])
			.map((abschnitt) => `${abschnitt.verkehrsmittel?.name ?? ""}@${abschnitt.abfahrtsZeitpunkt ?? ""}`)
			.join("|");

	function poolPut(key, raw, at) {
		if (!key) return;
		let trips = tripPool.get(key);
		if (!trips) {
			if (tripPool.size >= MAX_POOL_ROUTES) tripPool.delete(tripPool.keys().next().value);
			tripPool.set(key, (trips = new Map()));
		}
		const id = tripId(raw);
		const known = trips.get(id);
		if (known && known.at > at) return;
		trips.delete(id);
		if (trips.size >= MAX_POOL_TRIPS) trips.delete(trips.keys().next().value);
		trips.set(id, { at, raw });
	}

	/**
	 * Merkt sich die Fahrten einer Antwort. Abgelegt wird unter den Bahnhöfen der Anfrage und
	 * unter denen, an denen die Fahrt wirklich beginnt und endet – beides kann die Suche brauchen.
	 */
	function poolAdd(body, verbindungen, at = Date.now()) {
		// Nur Sitzplatz oder mit Fahrrad: andere Preise, taugen nicht zum Vergleich.
		if (!body || body.sitzplatzOnly || body.bikeCarriage) return;
		let added = false;
		for (const full of verbindungen ?? []) {
			// Ohne Preis oder mit Teilpreis ist nichts gewonnen: Dann fragt die Suche lieber selbst.
			if (typeof full?.angebotsPreis?.betrag !== "number" || full.hasTeilpreis) continue;
			const raw = Core.slimVerbindung(full);
			const journey = Core.normalizeJourney(raw);
			if (journey.legs.length === 0) continue;
			const day = String(journey.legs[0].departure ?? "").slice(0, 10);
			poolPut(poolKey(body, body.abfahrtsHalt, body.ankunftsHalt, day), raw, at);
			poolPut(poolKey(body, journey.legs[0].from.extId, journey.legs.at(-1).to.extId, day), raw, at);
			added = true;
		}
		if (added) persistPool();
	}

	/** Gemerkte Fahrten für diese Anfrage (gleiche Strecke, gleicher Tag, gleiche Reisende). */
	function poolTrips(body) {
		const day = String(body.anfrageZeitpunkt ?? "").slice(0, 10);
		const trips = tripPool.get(poolKey(body, body.abfahrtsHalt, body.ankunftsHalt, day));
		if (!trips) return [];
		const now = Date.now();
		return [...trips.values()].filter((entry) => now - entry.at < DAY_CACHE_MS).map((entry) => entry.raw);
	}

	function persistPool() {
		clearTimeout(poolTimer);
		poolTimer = setTimeout(() => {
			const now = Date.now();
			const fresh = {};
			for (const [key, trips] of tripPool) {
				const entries = [...trips.values()].filter((entry) => now - entry.at < DAY_CACHE_MS);
				if (entries.length) fresh[key] = entries;
				else tripPool.delete(key);
			}
			// Passt es nicht in den Speicher, bleibt es eben beim Merken bis zum Neuladen.
			Promise.resolve(chrome.storage.local.set({ [POOL_KEY]: fresh })).catch(() => {});
		}, 2000);
	}

	const poolReady = chrome.storage.local
		.get(POOL_KEY)
		.then((saved) => {
			for (const [key, entries] of Object.entries(saved?.[POOL_KEY] ?? {})) {
				for (const entry of entries ?? []) {
					if (entry?.raw && Date.now() - entry.at < DAY_CACHE_MS) poolPut(key, entry.raw, entry.at);
				}
			}
		})
		.catch(() => {});

	// Laufwege von Zügen (alle Halte): ändern sich am Tag nicht, also eine Stunde merken –
	// egal ob das Addon gefragt hat oder die Seite (beim Aufklappen einer Fahrt).
	const runCache = new Map(); // Fahrtkennung → { at, pending }

	// ------------------------------------------------ Aus gesehenen Preisen lernen
	// Je Bahnhofspaar merkt sich das Addon lokal, wie teuer ein Teil-Ticket im Verhältnis zu
	// seinem Anteil an der Fahrzeit war. Das bestimmt nur, was die Suche zuerst fragt.
	// Dazu ein Zähler, wie viele gefragte Teilstrecken am Ende im besten Ergebnis steckten.
	const RATIOS_KEY = "priceRatios";
	const TALLY_KEY = "searchTally";
	const MAX_RATIOS = 300;
	const RATIO_MAX_AGE_MS = 60 * 24 * 3600_000;
	let priceRatios = {}; // "von-nach" → { r, n, at }
	let searchTally = { searches: 0, asked: 0, answered: 0, used: 0 };
	const learnReady = chrome.storage.local
		.get([RATIOS_KEY, TALLY_KEY])
		.then((saved) => {
			priceRatios = saved?.[RATIOS_KEY] ?? {};
			searchTally = { ...searchTally, ...saved?.[TALLY_KEY] };
		})
		.catch(() => {});

	const learnedPriors = () =>
		Object.fromEntries(
			Object.entries(priceRatios)
				.filter(([, entry]) => Date.now() - entry.at < RATIO_MAX_AGE_MS)
				.map(([key, entry]) => [key, entry.r])
		);

	function learnFrom(result) {
		const now = Date.now();
		for (const { key, ratio } of result.observations ?? []) {
			if (!Number.isFinite(ratio)) continue;
			const value = Math.min(3, Math.max(0.1, ratio));
			const known = priceRatios[key];
			// Neue Preise zählen stärker als alte, ein einzelner Ausreißer aber nicht allein.
			priceRatios[key] = known
				? { r: known.r * 0.7 + value * 0.3, n: known.n + 1, at: now }
				: { r: value, n: 1, at: now };
		}
		priceRatios = Object.fromEntries(
			Object.entries(priceRatios)
				.filter(([, entry]) => now - entry.at < RATIO_MAX_AGE_MS)
				.sort((a, b) => b[1].at - a[1].at)
				.slice(0, MAX_RATIOS)
		);
		const { asked = 0, answered = 0, used = 0 } = result.stats ?? {};
		if (asked > 0) {
			searchTally = {
				searches: searchTally.searches + 1,
				asked: searchTally.asked + asked,
				answered: searchTally.answered + answered,
				used: searchTally.used + used,
			};
		}
		Promise.resolve(
			chrome.storage.local.set({ [RATIOS_KEY]: priceRatios, [TALLY_KEY]: searchTally })
		).catch(() => {});
	}

	// ------------------------------------------------ Schon geprüfte Fahrten
	// Ergebnisse bleiben eine Viertelstunde gemerkt – auch über Neuladen, Tageswechsel und
	// andere bahn.de-Tabs. Die Ersparnis steht dann sofort in der Liste, ohne neue Anfrage.
	const RESULTS_KEY = "checkedResults";
	const MAX_RESULTS = 20;
	let checkedResults = {};
	const checkedReady = chrome.storage.local
		.get(RESULTS_KEY)
		.then((saved) => {
			checkedResults = saved?.[RESULTS_KEY] ?? {};
		})
		.catch(() => {});

	const resultKey = (journey, opts) => JSON.stringify([
		journey.legs.map((leg) => [leg.name, leg.departure, leg.from?.id]),
		opts,
		stopGain.value,
		// Alte Ergebnisse mit falscher D-Ticket-Abdeckung nicht erneut anzeigen.
		...(opts.travelClass === 1 && opts.deutschlandTicket ? ["first-class-dticket-v2"] : []),
	]);

	function recallResult(journey, opts) {
		const entry = checkedResults[resultKey(journey, opts)];
		return entry && Date.now() - entry.at < CACHE_MS ? entry.result : null;
	}

	function rememberResult(journey, opts, result) {
		checkedResults[resultKey(journey, opts)] = { at: Date.now(), result: { ...result, observations: [] } };
		checkedResults = Object.fromEntries(
			Object.entries(checkedResults)
				.filter(([, entry]) => Date.now() - entry.at < CACHE_MS)
				.sort((a, b) => b[1].at - a[1].at)
				.slice(0, MAX_RESULTS)
		);
		// Passt es nicht in den Speicher, bleibt es eben beim Merken bis zum Neuladen.
		Promise.resolve(chrome.storage.local.set({ [RESULTS_KEY]: checkedResults })).catch(() => {});
	}

	// Eine Fahrt ist ein Objekt – egal ob im Panel oder direkt in der Liste von bahn.de angetippt.
	// So zeigen beide Stellen immer denselben Stand.
	const connCache = new Map();

	function connFor(raw, opts, slot = 0) {
		const journey = Core.normalizeJourney(raw);
		const key = resultKey(journey, opts);
		let conn = connCache.get(key);
		if (!conn) {
			if (connCache.size >= 400) connCache.clear();
			conn = { raw, slot, opts, journey, result: null };
			connCache.set(key, conn);
		}
		conn.slot = slot;
		conn.result ??= recallResult(journey, opts);
		return conn;
	}

	// ---------------------------------------- Was bahn.de selbst schon geladen hat
	// page-bridge.js liest im Seitenkontext die Antworten auf die eigenen Suchen der Seite mit.
	// Was dabei ankommt, landet im selben Zwischenspeicher wie unsere Antworten: Dieselbe Frage
	// geht dann gar nicht erst noch einmal an bahn.de.
	const pageLists = new Map(); // Schlüssel mit Uhrzeit → { at, response }
	// Jede Fahrt, die bahn.de zuletzt gezeigt hat: So erkennt das Addon die Zeilen der Liste.
	const MAX_PAGE_TRIPS = 400;
	let pageTrips = []; // [{ raw, at }]

	function rememberTrips(verbindungen, at) {
		pageTrips.push(...verbindungen.map((raw) => ({ raw, at })));
		if (pageTrips.length > MAX_PAGE_TRIPS) pageTrips = pageTrips.slice(-MAX_PAGE_TRIPS);
		scheduleRows();
	}

	function takeFromPage(kind, body, response, at = Date.now()) {
		if (kind === "fahrt") {
			// Die Seite hat den Laufweg eines Zuges geladen: Das Addon muss ihn nicht mehr holen.
			if (body.journeyId && Array.isArray(response?.halte)) {
				if (runCache.size >= 100) runCache.clear();
				runCache.set(String(body.journeyId), { at, pending: Promise.resolve(response) });
			}
			return;
		}
		if (kind === "recon") {
			// Die Seite hat eine einzelne Fahrt mit aktuellem Preis nachgeladen (Klick auf eine Fahrt).
			if (response?.verbindungen?.length) {
				poolAdd(body, response.verbindungen, at);
				rememberTrips(response.verbindungen, at);
			}
			return;
		}
		if (kind === "tagesbestpreis") {
			const slots = toSlots(response);
			if (!slots.some((slot) => slot.verbindungen.length)) return;
			rememberTrips(slots.flatMap((slot) => slot.verbindungen), at);
			poolAdd(body, slots.flatMap((slot) => slot.verbindungen), at);
			if (body.pagingReference) return;
			const key = Core.requestKey(body);
			dayCache.set(key, { at, pending: Promise.resolve(slots) });
			dayStore.set(key, { at, slots });
			persistDays();
		} else if (kind === "fahrplan" && response?.verbindungen?.length) {
			rememberTrips(response.verbindungen, at);
			// Jede Fahrt mit Preis kann später ein Teil-Ticket sein – auch aus "Früher"/"Später".
			poolAdd(body, response.verbindungen, at);
			// "Früher"/"Später" ist keine eigene Suche: nur zum Wiedererkennen der Zeilen.
			if (body.pagingReference) return;
			if (pageLists.size >= 20) pageLists.clear();
			pageLists.set(Core.requestKey(body, { withTime: true }), { at, response });
		}
	}

	window.addEventListener("message", (event) => {
		const data = event.data;
		if (event.source !== window || event.origin !== location.origin) return;
		if (data?.source !== "split-ticket-bridge" || !data.body || !data.response) return;
		// Nachgereichte Antworten behalten ihr Alter: Was vor einer Stunde kam, gilt nicht als neu.
		const at = Math.min(Date.now(), Number(data.at) || Date.now());
		Promise.all([cacheReady, poolReady]).then(() => takeFromPage(data.kind, data.body, data.response, at));
	});
	// Antworten von vor unserem Start nachreichen lassen; die erste eigene Anfrage wartet kurz darauf.
	window.postMessage({ source: "split-ticket-addon", type: "replay" }, location.origin);
	const pageReplayed = Promise.all([cacheReady, poolReady, new Promise((done) => setTimeout(done, 150))]);

	/** Die Ergebnisliste, die bahn.de für genau diese Suche schon geladen hat, sonst null. */
	async function pageList(body) {
		await pageReplayed;
		const entry = pageLists.get(Core.requestKey(body, { withTime: true }));
		return entry && Date.now() - entry.at < CACHE_MS ? entry.response : null;
	}

	const api = {
		getVerbindung: (vbid) =>
			request(`/web/api/angebote/verbindung/${encodeURIComponent(vbid)}`),
		recon: (body) => request("/web/api/angebote/recon", body),
		// Laufweg eines Zuges: alle Halte, auch die hinter dem Ziel der Fahrt.
		trainRun: (journeyId) => {
			const key = String(journeyId);
			const cached = runCache.get(key);
			if (cached && Date.now() - cached.at < DAY_CACHE_MS) return cached.pending;
			const pending = request(`/web/api/reiseloesung/fahrt?journeyId=${encodeURIComponent(journeyId)}`);
			pending.catch(() => runCache.delete(key));
			if (runCache.size >= 100) runCache.clear();
			runCache.set(key, { at: Date.now(), pending });
			return pending;
		},
		list: async (body) => (await pageList(body)) ?? request("/web/api/angebote/fahrplan", body),
		pageList,
		daySlots,
		// Was schon bekannt ist, ohne Anfrage: Tagesabfragen und das Gedächtnis je Teilstrecke.
		peekDay,
		// Erzeugt bei bahn.de einen Link zu genau einer Fahrt (dieselbe Funktion wie "Teilen").
		share: (body) => {
			// Derselbe Abschnitt kommt in mehreren Aufteilungen vor: den Link nur einmal holen.
			const key = JSON.stringify(body);
			const cached = shareCache.get(key);
			if (cached && Date.now() - cached.at < DAY_CACHE_MS) return cached.pending;
			const pending = request("/web/api/angebote/verbindung/teilen", body);
			pending.catch(() => shareCache.delete(key));
			if (shareCache.size >= 200) shareCache.clear();
			shareCache.set(key, { at: Date.now(), pending });
			return pending;
		},
		// Alle Züge des Tages auf einer Teilstrecke, ohne Gliederung nach Tageszeit.
		searchDay: async (body) => ({
			verbindungen: (await daySlots(body)).flatMap((slot) => slot.verbindungen),
		}),
		// Gleiche Teilstrecken kommen bei mehreren Verbindungen wieder vor: eine Stunde merken.
		search: (body) => {
			const key = JSON.stringify(body);
			const cached = searchCache.get(key);
			if (cached && Date.now() - cached.at < DAY_CACHE_MS) return cached.pending;

			const pending = request("/web/api/angebote/fahrplan", body);
			pending.then(
				(response) => poolAdd(body, response?.verbindungen),
				() => searchCache.delete(key)
			);
			if (searchCache.size >= 400) searchCache.clear();
			searchCache.set(key, { at: Date.now(), pending });
			return pending;
		},
	};

	// ------------------------------------------------------------- Hilfsmittel

	/** Kleiner DOM-Baukasten; Texte landen immer als Text, nie als HTML. */
	function el(tag, props = {}, children = []) {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(props)) {
			if (key === "class") node.className = value;
			else if (key === "text") node.textContent = value;
			else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
			else node.setAttribute(key, value);
		}
		node.append(...[].concat(children).filter(Boolean));
		return node;
	}

	/** Linien-Icon aus einem SVG-Pfad (24er-Raster). */
	function icon(pathData, size = 16) {
		const ns = "http://www.w3.org/2000/svg";
		const svg = document.createElementNS(ns, "svg");
		const attrs = {
			viewBox: "0 0 24 24",
			width: size,
			height: size,
			fill: "none",
			stroke: "currentColor",
			"stroke-width": 2,
			"stroke-linecap": "round",
			"stroke-linejoin": "round",
			"aria-hidden": "true",
		};
		for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, value);
		const path = document.createElementNS(ns, "path");
		path.setAttribute("d", pathData);
		svg.append(path);
		return svg;
	}

	const SVG_NS = "http://www.w3.org/2000/svg";
	function shape(tag, attrs) {
		const node = document.createElementNS(SVG_NS, tag);
		for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
		return node;
	}

	/**
	 * Schnellzug in Seitenansicht: Triebkopf (rechts, in Fahrtrichtung) und zwei Wagen.
	 * Eigene Zeichnung, kein Logo. Jedes Fahrzeug ist eine eigene Gruppe, damit die Wagen
	 * in der Animation leicht versetzt federn können.
	 */
	function trainDrawing() {
		const BODY = "#fbfcfd";
		const ROOF = "#e3e8ee";
		const OUTLINE = "#8d98a5";
		const GLASS = "#1d2733";
		const STRIPE = "#2442b8"; // Farbe des Addons, nicht die der Bahn
		const DARK = "#2a313b";
		const svg = shape("svg", { viewBox: "0 0 152 25", "aria-hidden": "true" });

		const group = (index, children) => {
			const node = shape("g", { class: "car", style: `--car:${index}` });
			node.append(...children.filter(Boolean));
			return node;
		};
		// Drehgestell mit zwei Rädern; die Räder drehen sich während der Fahrt.
		const bogie = (x) => [
			shape("rect", { x, y: 18.2, width: 11, height: 2, rx: 1, fill: DARK }),
			...[x + 2.6, x + 8.4].map((cx) => {
				const wheel = shape("g", { class: "wheel" });
				wheel.append(
					shape("circle", { cx, cy: 20.6, r: 2.1, fill: DARK }),
					shape("path", { d: `M${cx - 1.3} 20.6h2.6`, stroke: "#7a8592", "stroke-width": 0.6 })
				);
				return wheel;
			}),
		];
		// Einzelne Fenster statt eines Bandes: wirkt wie ein echter Wagen.
		const windows = (x, from, to, height = 4.4) => {
			const nodes = [];
			for (let left = x + from; left + 4.6 <= x + to; left += 5.8) {
				nodes.push(shape("rect", { x: left, y: 7.6, width: 4.6, height, rx: 0.9, fill: GLASS }));
			}
			return nodes;
		};
		const door = (x) =>
			shape("rect", { x, y: 7, width: 3.6, height: 11.2, rx: 0.8, fill: "none", stroke: "#b5bec8", "stroke-width": 0.6 });

		const coach = (index, x, pantograph) =>
			group(index, [
				...bogie(x + 4),
				...bogie(x + 29),
				pantograph &&
					shape("path", {
						d: `M${x + 15} 4.300l4.500-3.300h6.500M${x + 21.500} 1l-2.500 3.300`,
						fill: "none",
						stroke: "#66717e",
						"stroke-width": 0.7,
						"stroke-linecap": "round",
						"stroke-linejoin": "round",
					}),
				shape("rect", { x, y: 4.3, width: 44, height: 14.4, rx: 2.2, fill: BODY, stroke: OUTLINE, "stroke-width": 0.8 }),
				// Dach etwas dunkler: gibt dem Wagen Tiefe ohne Verlauf.
				shape("path", { d: `M${x + 2.2} 4.700h39.600a1.800 1.800 0 0 1 1.800 1.800v.3H${x + 0.4}v-.3a1.800 1.800 0 0 1 1.800-1.800Z`, fill: ROOF }),
				door(x + 2.4),
				door(x + 38),
				...windows(x, 7.4, 37.2),
				shape("rect", { x: x + 0.4, y: 14.4, width: 43.2, height: 1.4, fill: STRIPE }),
			]);

		svg.append(
			// Übergänge zwischen den Fahrzeugen (liegen hinter den Wagenkästen)
			shape("rect", { x: 45, y: 7.2, width: 6, height: 9.6, rx: 1, fill: DARK }),
			shape("rect", { x: 93, y: 7.2, width: 6, height: 9.6, rx: 1, fill: DARK }),
			coach(2, 1.5, false),
			coach(1, 49.5, true),
			group(0, [
				...bogie(101),
				...bogie(128),
				// Triebkopf mit Stromlinien-Nase
				shape("path", {
					d: "M99.500 4.300h27c10.500 0 18.700 5.200 22.600 11.200 1.100 1.700.200 3.200-1.900 3.200H99.500a2 2 0 0 1-2-2V6.300a2 2 0 0 1 2-2Z",
					fill: BODY,
					stroke: OUTLINE,
					"stroke-width": 0.8,
				}),
				shape("path", { d: "M99.700 4.700h26.800c3.500 0 6.800.6 9.700 1.700H98v-.1a1.600 1.600 0 0 1 1.700-1.600Z", fill: ROOF }),
				door(100.4),
				...windows(100, 5.6, 26),
				// Frontscheibe mit Lichtkante
				shape("path", { d: "M128.200 7.600c4.800.200 9.200 2 12.300 4.600h-12.300Z", fill: GLASS }),
				shape("path", { d: "M129.600 8.600c3 .3 5.700 1.300 7.800 2.700", stroke: "#ffffff", "stroke-width": 0.6, "stroke-linecap": "round", fill: "none", opacity: 0.4 }),
				shape("path", { d: "M97.900 14.400h49.200l1.400 1.400H97.900Z", fill: STRIPE }),
				// Scheinwerfer mit leichtem Schein
				shape("circle", { class: "lamp-glow", cx: 147.4, cy: 13.1, r: 2.4, fill: "#ffd76a", opacity: 0.35 }),
				shape("circle", { cx: 147.4, cy: 13.1, r: 0.9, fill: "#ffe08a" }),
			])
		);
		return svg;
	}

	const ICON = {
		ticket: "M3 9V6h18v3a3 3 0 0 0 0 6v3H3v-3a3 3 0 0 0 0-6ZM12 6v2m0 3v2m0 3v2",
		close: "M6 6l12 12M18 6 6 18",
		chevron: "m6 9 6 6 6-6",
		external: "M14 5h5v5M19 5l-8 8M11 7H6v11h11v-5",
		check: "m5 12 5 5 9-10",
		settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4",
		warning: "M12 4.500 3 19.500h18L12 4.500ZM12 10.500v4M12 17.200v.100",
		clock: "M12 7.500V12l3 2M12 3.500a8.500 8.500 0 1 0 0 17 8.500 8.500 0 0 0 0-17Z",
	};

	const formatPrice = (amount) => `${amount.toFixed(2).replace(".", ",")} €`;
	const formatTime = (iso) => iso.slice(11, 16);
	const formatDate = (iso) =>
		new Date(iso).toLocaleDateString("de-DE", {
			weekday: "short",
			day: "2-digit",
			month: "2-digit",
			year: "numeric",
		});

	// ------------------------------------------------------------------ Styles

	const STYLES = `
:host { all: initial; }
* { box-sizing: border-box; }
.root {
	--bg: #ffffff; --surface: #f3f5f8; --raised: #ffffff; --text: #111827; --muted: #4b5563;
	--line: #d9dee5; --accent: #2442b8; --accent-strong: #1b3293; --on-accent: #ffffff;
	--good: #2442b8; --good-bg: #eef1fb; --warn-bg: #fff4d6; --warn-text: #5a3e00;
	--error: #b3261e; --error-bg: #fde9e7; --error-text: #8a1c1c;
	--shadow: 0 0 0 1px rgba(17, 24, 39, .06), 0 16px 40px -12px rgba(17, 24, 39, .28);
	--ease-out: cubic-bezier(0.23, 1, 0.32, 1);
	--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);
	--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);
	font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
	color: var(--text);
}
@media (prefers-color-scheme: dark) {
	.root {
		--bg: #121519; --surface: #1b1f25; --raised: #242931; --text: #eceff3; --muted: #a3abb6;
		--line: #2e343d; --accent: #8fa2ff; --accent-strong: #aebbff; --on-accent: #0b1440;
		--good: #aebbff; --good-bg: #1a2142; --warn-bg: #3a3014; --warn-text: #f1d58a;
		--error: #ff8a80; --error-bg: #42201e; --error-text: #f7b9b5;
		--shadow: 0 24px 60px rgba(0, 0, 0, .55), 0 2px 8px rgba(0, 0, 0, .3);
	}
}
button, input { font: inherit; color: inherit; }
button { cursor: pointer; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
[hidden] { display: none !important; }
.num { font-variant-numeric: tabular-nums; white-space: nowrap; }

/* ---------- Startknopf ---------- */
.launcher {
	position: fixed; right: 20px; bottom: 20px; z-index: 2147483646;
	display: inline-flex; align-items: center; gap: 8px;
	padding: 11px 18px 11px 14px; border: 0; border-radius: 999px;
	background: var(--accent); color: var(--on-accent); font-weight: 650;
	box-shadow: 0 8px 24px rgba(10, 117, 100, .35), 0 2px 6px rgba(0, 0, 0, .18);
	transition: transform 160ms var(--ease-out), opacity 160ms ease, background-color 160ms ease;
}
.launcher:active { transform: scale(.96); }
.launcher.away { opacity: 0; transform: translateY(10px) scale(.94); pointer-events: none; }
@media (hover: hover) and (pointer: fine) {
	.launcher:hover { background: var(--accent-strong); }
}

/* ---------- Panel ---------- */
.panel {
	position: fixed; top: 12px; right: 12px; bottom: 12px; z-index: 2147483647;
	width: min(412px, calc(100vw - 24px)); display: flex; flex-direction: column;
	background: var(--bg); border: 1px solid var(--line); border-radius: 18px;
	box-shadow: var(--shadow); overflow: hidden;
	transform: translateX(calc(100% + 28px)); opacity: 0; visibility: hidden;
	/* Schließen ist schneller als Öffnen. */
	transition: transform 240ms var(--ease-drawer), opacity 180ms ease, visibility 0s linear 240ms;
}
.panel.open {
	transform: none; opacity: 1; visibility: visible;
	transition: transform 440ms var(--ease-drawer), opacity 200ms ease, visibility 0s;
}
.head {
	display: flex; align-items: center; gap: 10px; padding: 14px 14px 14px 18px;
	border-bottom: 1px solid var(--line);
}
.badge {
	display: grid; place-items: center; width: 30px; height: 30px; border-radius: 9px;
	background: var(--good-bg); color: var(--good);
}
.head h2 { flex: 1; margin: 0; font-size: 16px; font-weight: 700; letter-spacing: -.01em; }
.icon-btn {
	display: grid; place-items: center; width: 34px; height: 34px; border: 0; border-radius: 10px;
	background: transparent; color: var(--muted);
	transition: transform 140ms var(--ease-out), background-color 140ms ease, color 140ms ease;
}
.icon-btn:active { transform: scale(.92); }
@media (hover: hover) and (pointer: fine) {
	.icon-btn:hover { background: var(--surface); color: var(--text); }
}
.body {
	flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 18px;
	display: grid; gap: 16px; align-content: start; scrollbar-width: thin;
}
.results { display: grid; gap: 12px; }

/* ---------- Formular ---------- */
form { display: grid; gap: 14px; }
.field { display: grid; gap: 6px; }
.field > span, .legend { font-size: 12px; font-weight: 600; color: var(--muted); }
.input {
	width: 100%; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px;
	background: var(--bg); color: var(--text); font-size: 14px;
	transition: border-color 150ms ease, box-shadow 150ms ease;
}
.input::placeholder { color: var(--muted); opacity: .75; }
.input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent); }
.input.invalid { border-color: var(--error); }
.input.shake { animation: shake 320ms var(--ease-out); }
.help { margin: 0; font-size: 12px; color: var(--muted); min-height: 17px; }
.help.ok { color: var(--good); font-weight: 600; }
.help.bad { color: var(--error); }
.help svg { vertical-align: -3px; margin-right: 3px; }

.seg {
	position: relative; display: grid; grid-template-columns: repeat(var(--n), 1fr);
	padding: 3px; border-radius: 10px; background: var(--surface);
}
.seg .thumb {
	position: absolute; top: 3px; bottom: 3px; left: 3px; width: calc((100% - 6px) / var(--n));
	border-radius: 8px; background: var(--raised);
	box-shadow: 0 1px 3px rgba(0, 0, 0, .14), 0 0 0 1px rgba(0, 0, 0, .04);
	transition: transform 220ms var(--ease-out);
}
.seg label { position: relative; display: grid; place-items: center; cursor: pointer; }
.seg input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
.seg label span {
	padding: 7px 4px; font-size: 13px; font-weight: 600; color: var(--muted);
	transition: color 160ms ease;
}
.seg input:checked + span { color: var(--text); }
.seg input:focus-visible + span { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }

.pair { display: grid; grid-template-columns: 96px 1fr; gap: 12px; align-items: end; }
.switch {
	display: flex; align-items: center; justify-content: space-between; gap: 10px;
	padding: 9px 12px; border: 1px solid var(--line); border-radius: 10px; cursor: pointer;
	font-weight: 600; font-size: 13px;
}
.switch input { position: absolute; opacity: 0; pointer-events: none; }
.switch i {
	position: relative; flex: none; width: 36px; height: 20px; border-radius: 999px;
	background: var(--line); transition: background-color 180ms ease;
}
.switch i::after {
	content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px;
	border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, .3);
	transition: transform 200ms var(--ease-out);
}
.switch input:checked + i { background: var(--accent); }
.switch input:checked + i::after { transform: translateX(16px); }
.switch input:focus-visible + i { outline: 2px solid var(--accent); outline-offset: 2px; }

.primary {
	display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%;
	padding: 12px 16px; border: 0; border-radius: 12px;
	background: var(--accent); color: var(--on-accent); font-weight: 700; font-size: 15px;
	transition: transform 160ms var(--ease-out), background-color 160ms ease, opacity 160ms ease;
}
.primary:active { transform: scale(.97); }
.primary:disabled { opacity: .6; cursor: default; transform: none; }
@media (hover: hover) and (pointer: fine) {
	.primary:not(:disabled):hover { background: var(--accent-strong); }
}
.spinner {
	width: 15px; height: 15px; border-radius: 50%;
	border: 2px solid color-mix(in srgb, var(--on-accent) 35%, transparent);
	border-top-color: var(--on-accent); animation: spin 600ms linear infinite;
}

/* ---------- Einstellungen (einklappbar) ---------- */
.settings { border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
.settings-head {
	display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 10px; width: 100%;
	padding: 9px 12px 9px 14px; border: 0; background: transparent; text-align: left;
	transition: background-color 140ms ease;
}
@media (hover: hover) and (pointer: fine) { .settings-head:hover { background: var(--surface); } }
.settings-head .sub, .settings-head .title { display: block; }
.settings-head .title { font-size: 13px; }
.settings-body { display: grid; gap: 14px; padding: 6px 14px 14px; }
.settings.open .chev { transform: rotate(180deg); }
.settings.open .fold { grid-template-rows: 1fr; }
.settings.open .fold > div { opacity: 1; }

.empty {
	display: grid; justify-items: center; gap: 6px; padding: 20px 16px 16px; text-align: center;
	border-radius: 14px; background: var(--surface);
}
.empty .train { position: static; width: 96px; height: 30px; margin: 0 0 4px; }
.empty .train svg { animation: none; }
.empty span { font-size: 13px; color: var(--muted); }

/* ---------- Erkannte Suche ---------- */
.detected { display: grid; gap: 2px; padding: 12px 14px; border-radius: 14px; background: var(--good-bg); }
.detected small { display: flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 700; color: var(--good); }
.detected strong { font-size: 15px; letter-spacing: -.01em; }
/* Tagesübersicht: günstigster Preis je Tageszeit */
.day { display: grid; gap: 10px; padding: 12px 12px 8px; border: 1px solid var(--line); border-radius: 14px; }
.day-head strong { display: block; font-size: 14px; letter-spacing: -.01em; }
.day-head span { font-size: 12px; font-weight: 650; color: var(--good); }
.bars { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 4px; align-items: end; }
.bar-btn {
	display: grid; justify-items: center; align-content: end; gap: 4px; padding: 6px 2px 5px;
	border: 1px solid transparent; border-radius: 10px; background: transparent;
	transition: background-color 140ms ease, border-color 140ms ease, transform 140ms var(--ease-out);
}
.bar-btn:active { transform: scale(.96); }
.bar-btn.active { border-color: var(--accent); background: var(--surface); }
@media (hover: hover) and (pointer: fine) { .bar-btn:hover { background: var(--surface); } }
.bar {
	width: 100%; max-width: 30px; border-radius: 6px 6px 3px 3px; background: var(--line);
	transform-origin: bottom; animation: grow 460ms var(--ease-out) both; animation-delay: var(--delay, 0ms);
}
.bar-btn.cheapest .bar { background: var(--accent); }
.bar-btn.cheapest .bar-price { color: var(--good); font-weight: 750; }
.bar-price { font-size: 11px; font-weight: 600; }
.bar-time { font-size: 11px; color: var(--muted); }
@keyframes grow { from { transform: scaleY(.15); opacity: 0; } }

.conns { display: grid; gap: 8px; }
.conn {
	display: grid; grid-template-columns: 1fr auto; gap: 10px; align-items: center; width: 100%;
	padding: 11px 12px 11px 14px; border: 1px solid var(--line); border-radius: 12px;
	background: var(--bg); text-align: left;
	transition: transform 140ms var(--ease-out), border-color 160ms ease, background-color 140ms ease, opacity 160ms ease;
}
.conn:active { transform: scale(.985); }
.conn.active { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.conns.busy .conn:not(.active) { opacity: .5; }
.conn .sub { display: block; }
.conn-right { display: grid; justify-items: end; gap: 2px; }
.conn-state { font-size: 12px; font-weight: 700; color: var(--accent); }
.conn-state.none { color: var(--muted); font-weight: 600; }
.price.now { color: var(--good); }
.price .old { margin-right: 6px; font-size: 12px; font-weight: 500; color: var(--muted); }
/* Fortschritt und Ergebnis klappen direkt unter der angeklickten Verbindung auf. */
.detail { display: grid; gap: 12px; }
.detail:not(:has(.status:not([hidden]), .results > *)) { display: none; }
.conns .detail { padding: 4px 0 10px; }

@media (hover: hover) and (pointer: fine) { .conn:hover { background: var(--surface); } }
.all-btn { justify-self: start; margin: 2px 0 0; }
.all-btn:disabled { opacity: .6; cursor: default; }
.link-section { display: grid; gap: 14px; }
.link-toggle {
	justify-self: start; padding: 0; border: 0; background: none; color: var(--muted);
	font-size: 13px; text-decoration: underline; text-underline-offset: 3px;
}
.launcher .ping { width: 8px; height: 8px; border-radius: 50%; background: var(--on-accent); }
.launcher.has { animation: nudge 520ms var(--ease-out); }
@keyframes nudge { 40% { transform: translateY(-6px); } }

/* ---------- Suche läuft ---------- */
.status {
	display: grid; gap: 12px; padding: 14px; border-radius: 14px; background: var(--surface);
	/* Die verschobene Zugspur darf das Panel nicht seitlich scrollbar machen. */
	overflow: clip;
	transition: opacity 220ms ease, transform 260ms var(--ease-out);
	@starting-style { opacity: 0; transform: translateY(8px); }
}
.status-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.status-text { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.status-count { font-size: 12px; color: var(--muted); }
.status-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 28px; }
.found { font-size: 13px; font-weight: 650; color: var(--good); }
.text-btn {
	padding: 5px 10px; border: 1px solid var(--line); border-radius: 8px; background: transparent;
	font-size: 13px; font-weight: 600; margin-left: auto;
	transition: transform 140ms var(--ease-out), background-color 140ms ease;
}
.text-btn:active { transform: scale(.96); }
@media (hover: hover) and (pointer: fine) { .text-btn:hover { background: var(--bg); } }

.route { position: relative; height: 34px; margin: 0 30px; }
.route .rail, .route .fill {
	position: absolute; left: 0; right: 0; top: 23px; height: 2px; border-radius: 1px;
}
.route .rail { background: var(--line); }
.route .fill {
	background: var(--accent); transform-origin: left center; transform: scaleX(0);
	transition: transform 700ms var(--ease-in-out);
}
.dot {
	position: absolute; top: 20px; width: 8px; height: 8px; margin-left: -4px; border-radius: 50%;
	background: var(--surface); border: 2px solid var(--line);
	transition: border-color 200ms ease, background-color 200ms ease, transform 260ms var(--ease-out);
}
.dot.end { top: 18px; width: 12px; height: 12px; margin-left: -6px; background: var(--text); border-color: var(--text); }
.dot.done { border-color: var(--accent); }
.dot.hit { background: var(--accent); border-color: var(--accent); transform: scale(1.5); }
.train-lane {
	position: absolute; inset: 0; transform: translateX(0);
	transition: transform 700ms var(--ease-in-out);
}
.train { position: absolute; left: 0; top: 4px; width: 60px; height: 19px; margin-left: -30px; }
.train svg {
	display: block; width: 100%; height: 100%; overflow: visible;
	filter: drop-shadow(0 2px 2px rgba(0, 0, 0, .28));
	animation: bob 800ms ease-in-out infinite;
}
.loader {
	display: grid; justify-items: center; gap: 10px; padding: 20px 12px 14px;
	border-radius: 14px; background: var(--surface); overflow: clip;
	font-size: 13px; font-weight: 600; color: var(--muted);
}
.scene { position: relative; width: 100%; height: 34px; }
.scene .train { left: 50%; top: 0; width: 88px; height: 27px; margin-left: -44px; }
.ties {
	position: absolute; left: 0; right: 0; bottom: 2px; height: 3px; border-radius: 2px;
	background: repeating-linear-gradient(90deg, var(--line) 0 14px, transparent 14px 26px);
	animation: ties 420ms linear infinite;
}
.wind i {
	position: absolute; right: calc(50% + 50px); height: 2px; border-radius: 1px;
	background: var(--muted); opacity: 0; animation: wind 760ms linear infinite;
}
.wind i:nth-child(1) { top: 6px; width: 18px; }
.wind i:nth-child(2) { top: 13px; width: 28px; animation-delay: 250ms; }
.wind i:nth-child(3) { top: 20px; width: 14px; animation-delay: 480ms; }

/* ---------- Ergebnis ---------- */
.enter { animation: rise 360ms var(--ease-out) both; animation-delay: var(--delay, 0ms); }
h3 { margin: 6px 0 -4px; font-size: 12px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; color: var(--muted); }
.note { padding: 11px 13px; border-radius: 12px; font-size: 13px; }
.note.error { background: var(--error-bg); color: var(--error-text); }
.note.warn { background: var(--warn-bg); color: var(--warn-text); }
.note.good { background: var(--good-bg); color: var(--good); font-weight: 650; }
.note.info { background: var(--surface); color: var(--muted); }

.hero { padding: 16px 18px; border-radius: 16px; background: var(--good-bg); color: var(--good); }
.hero small { display: block; font-size: 13px; font-weight: 600; }
.hero .big { display: block; margin: 2px 0; font-size: 38px; line-height: 1.1; font-weight: 800; letter-spacing: -.03em; }
.hero p { margin: 0; font-size: 13px; color: var(--text); }

.card { border: 1px solid var(--line); border-radius: 14px; background: var(--bg); overflow: hidden; }
.card.best { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.plain { display: grid; gap: 4px; padding: 13px 14px; }
.row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.title { font-weight: 650; }
.price { font-weight: 750; }
.sub { font-size: 12px; color: var(--muted); }
.card-head {
	display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 10px; width: 100%;
	padding: 13px 12px 13px 14px; border: 0; background: transparent; text-align: left;
	transition: background-color 140ms ease;
}
@media (hover: hover) and (pointer: fine) { .card-head:hover { background: var(--surface); } }
.card-head .sub { display: block; }
.tag {
	display: inline-block; margin-top: 3px; padding: 2px 8px; border-radius: 999px;
	background: var(--good-bg); color: var(--good); font-size: 12px; font-weight: 700;
}
.chev { color: var(--muted); display: grid; transition: transform 240ms var(--ease-out); }
.card.open .chev { transform: rotate(180deg); }
.fold { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 260ms var(--ease-out); }
.card.open .fold { grid-template-rows: 1fr; }
.fold > div { min-height: 0; overflow: hidden; opacity: 0; transition: opacity 200ms ease; }
.card.open .fold > div { opacity: 1; }
.timeline { padding: 4px 14px 14px; border-top: 1px solid var(--line); }

.stop, .ride { display: grid; grid-template-columns: 40px 14px 1fr; column-gap: 10px; }
.stop { align-items: center; padding: 2px 0; }
.stop .time { font-weight: 650; font-size: 13px; }
.stop .name { font-weight: 650; }
.stop .name small { display: block; font-weight: 500; font-size: 12px; color: var(--good); }
.axis { position: relative; align-self: stretch; }
.axis::before { content: ""; position: absolute; left: 6px; top: 0; bottom: 0; width: 2px; background: var(--line); }
.stop:first-child .axis::before { top: 50%; }
.stop:last-child .axis::before { bottom: 50%; }
.axis i {
	position: absolute; left: 2px; top: 50%; width: 10px; height: 10px; margin-top: -5px;
	border-radius: 50%; background: var(--bg); border: 2px solid var(--text);
}
.stop.split .axis i { left: 0; width: 14px; height: 14px; margin-top: -7px; background: var(--accent); border-color: var(--accent); }
.ride-body {
	display: flex; align-items: center; justify-content: space-between; gap: 10px;
	margin: 6px 0; padding: 9px 10px 9px 12px; border-radius: 10px; background: var(--surface);
}
.ride-body b { display: block; font-size: 13px; }
.ride-right { display: flex; align-items: center; gap: 10px; }
.book {
	display: inline-flex; align-items: center; gap: 5px; padding: 6px 10px; border-radius: 8px;
	background: var(--accent); color: var(--on-accent); font-size: 13px; font-weight: 700;
	text-decoration: none; transition: transform 140ms var(--ease-out), background-color 140ms ease;
}
.book:active { transform: scale(.96); }
@media (hover: hover) and (pointer: fine) { .book:hover { background: var(--accent-strong); } }
.foot { margin: 0; font-size: 12px; color: var(--muted); }
.more-btn {
	display: block; text-align: center; text-decoration: none; color: inherit;
	padding: 10px 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg);
	font-weight: 650; transition: transform 140ms var(--ease-out), background-color 140ms ease;
}
.more-btn:active { transform: scale(.98); }
@media (hover: hover) and (pointer: fine) { .more-btn:hover { background: var(--surface); } }

@keyframes rise { from { opacity: 0; transform: translateY(10px); } }
@keyframes bob { 50% { transform: translateY(-1px); } }
@keyframes ties { to { background-position: -26px 0; } }
@keyframes wind {
	0% { opacity: 0; transform: translateX(12px); }
	30% { opacity: .55; }
	100% { opacity: 0; transform: translateX(-26px); }
}
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes shake {
	20% { transform: translateX(-5px); } 45% { transform: translateX(4px); }
	70% { transform: translateX(-2px); } 100% { transform: none; }
}

/* ---------- Reduzierte Oberfläche: wenig Rahmen, wenig Flächen, kaum Beschriftung ---------- */
.launcher { padding: 10px 16px 10px 12px; }
.head { gap: 2px; padding: 12px 10px 10px 18px; border-bottom: 0; }
.head-text { flex: 1; min-width: 0; }
.head h2 { font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.head small { display: block; font-size: 12px; color: var(--muted); }
.body { padding: 4px 18px 16px; gap: 14px; }
form { gap: 12px; }
.results, .detail { gap: 8px; }
.conns .detail { padding: 2px 0 12px; }

.settings { border: 0; border-radius: 12px; background: var(--surface); overflow: visible; }
.settings-body { padding: 14px; }
.settings .seg, .settings .input, .settings .switch { background: var(--bg); }
.empty { padding: 8px 0; background: transparent; }

.day { padding: 0; border: 0; }
.conns { gap: 0; }
.conn {
	padding: 12px 2px; border: 0; border-bottom: 1px solid var(--line); border-radius: 0;
	background: transparent;
}
.conn:active { transform: none; }
.conn.active { box-shadow: none; border-color: var(--line); }
.conn.active .title { color: var(--accent); }
.conn-state:empty { display: none; }

.link-btn, .all-btn, .link-toggle {
	padding: 0; margin: 0; border: 0; background: none; color: var(--muted);
	font-size: 13px; font-weight: 500; text-decoration: underline; text-underline-offset: 3px;
}
.all-btn { margin-top: 10px; }
.links { display: flex; flex-wrap: wrap; gap: 4px 18px; padding-left: 14px; }

.status { padding: 4px 0 0; gap: 4px; background: transparent; }
.status-row { align-items: baseline; }
.status-text { flex: 1; }

.note { padding: 0; font-size: 13px; }
.note.error, .note.warn, .note.good, .note.info { background: transparent; }
.note.warn, .note.info { color: var(--muted); }
.conns .note { padding-left: 14px; }

.card { border: 0; border-left: 2px solid var(--line); border-radius: 0; background: transparent; }
.card.best { border-color: var(--accent); box-shadow: none; }
.card.plain { padding: 0 0 0 12px; }
.card-head { padding: 6px 0 6px 12px; }
.saving-text { display: block; font-size: 12px; font-weight: 650; color: var(--good); }
.timeline { padding: 0 0 6px 12px; border-top: 0; }
.ride-body { margin: 0; padding: 4px 0; background: transparent; }
.book { padding: 0; background: transparent; color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
.foot { font-size: 11px; }
@media (hover: hover) and (pointer: fine) {
	.conn:hover, .card-head:hover, .book:hover, .all-btn:hover, .link-btn:hover { background: transparent; }
	.conn:hover .title, .link-btn:hover, .all-btn:hover, .link-toggle:hover { color: var(--accent); }
}

/* ---------- Noch knapper: eine Zeile je Fahrt, Preise nur wo nötig ---------- */
.launcher { width: 46px; height: 46px; padding: 0; justify-content: center; border-radius: 50%; }
.launcher .ping { position: absolute; top: 9px; right: 9px; width: 9px; height: 9px; border: 2px solid var(--accent); }
.conn { grid-template-columns: auto 1fr auto; gap: 12px; align-items: baseline; padding: 11px 2px; }
.meta { font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.extra { font-weight: 650; color: var(--text); }
.bars { gap: 2px; }
.bar-btn { border-color: transparent; }
.bar-btn.active { background: transparent; border-color: transparent; }
.bar-btn.active .bar { outline: 2px solid var(--accent); outline-offset: 2px; }
.bar-btn.active .bar-time { color: var(--text); font-weight: 650; }
.bar-price { visibility: hidden; }
.bar-btn.cheapest .bar-price, .bar-btn.active .bar-price { visibility: visible; }
.stop .name small { color: var(--muted); }
.settings .foot { margin-top: 2px; }
@media (hover: hover) and (pointer: fine) {
	.bar-btn:hover { background: transparent; }
	.bar-btn:hover .bar-price { visibility: visible; }
}

/* ---------- Klar und groß: verständlich für alle Altersgruppen ---------- */
.root { font-size: 15px; }
.head h2 { font-size: 17px; }
.head small { font-size: 13px; }
.hint-line { margin: 0; font-size: 14px; color: var(--muted); }
.status-text { font-size: 14px; }

.chips { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.chip {
	display: grid; gap: 1px; padding: 9px 6px; border: 1px solid var(--line); border-radius: 10px;
	background: var(--bg); text-align: center;
	transition: border-color 140ms ease, background-color 140ms ease, transform 140ms var(--ease-out);
}
.chip:active { transform: scale(.97); }
.chip b { font-size: 14px; }
.chip span { font-size: 13px; color: var(--muted); }
.chip.cheapest span { color: var(--good); font-weight: 700; }
.chip.active { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }

.conn { grid-template-columns: auto 1fr auto auto; gap: 10px; align-items: center; padding: 14px 2px; }
.conn .title, .conn .price { font-size: 16px; }
.meta, .conn-state { font-size: 13px; }
.conn .go { display: grid; color: var(--muted); transform: rotate(-90deg); }

.results { gap: 10px; }
.conns .detail { padding: 4px 0 18px; }
.verdict { display: grid; gap: 3px; }
.verdict strong { font-size: 18px; line-height: 1.25; letter-spacing: -.01em; }
.verdict.good strong { color: var(--good); }
.verdict span { font-size: 14px; color: var(--muted); }
.ticket { display: grid; gap: 4px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 12px; }
.ticket b { font-size: 16px; }
.ticket .price { font-size: 16px; }
.ticket .sub { font-size: 14px; }
.buy {
	width: 100%; min-height: 46px; margin-top: 8px; padding: 10px 14px; border: 0; border-radius: 10px;
	background: var(--accent); color: var(--on-accent); font-size: 16px; font-weight: 700;
	transition: transform 140ms var(--ease-out), background-color 140ms ease;
}
.buy:active { transform: scale(.98); }
.buy.secondary {
	margin-top: 0; border: 1px solid var(--line); background: transparent; color: var(--text);
	font-size: 15px; font-weight: 600;
}
.sum { margin: 0; font-size: 15px; font-weight: 700; text-align: right; }
.links { padding-left: 0; gap: 8px 18px; }
.link-btn, .all-btn, .link-toggle { font-size: 14px; }
.card.plain { padding: 0; border-left: 0; }
@media (hover: hover) and (pointer: fine) {
	.chip:hover { background: var(--surface); }
	.buy:hover { background: var(--accent-strong); }
	.buy.secondary:hover { background: var(--surface); }
}

/* ---------- Feinschliff der Bedienung ---------- */
.launcher.has { width: auto; padding: 0 18px 0 14px; gap: 8px; border-radius: 999px; font-size: 15px; }
.cheapest-link { justify-self: start; margin-bottom: 8px; color: var(--good); font-weight: 650; text-decoration: none; }
.day { display: grid; gap: 0; }
.conn .go { transition: transform 200ms var(--ease-out); }
.conn.active .go { transform: rotate(0deg); color: var(--accent); }
.buy svg { vertical-align: -3px; margin-right: 6px; }
.buy.done, .buy.secondary.done {
	border: 1px solid var(--good); background: transparent; color: var(--good); font-size: 15px; font-weight: 600;
}
@media (hover: hover) and (pointer: fine) {
	.buy.done:hover, .buy.secondary.done:hover { background: var(--good-bg); }
	.cheapest-link:hover { color: var(--accent-strong); text-decoration: underline; }
}

/* ---------- Letzte Reduktion: eine Auswahl, ein Satz, ein Knopf je Ticket ---------- */
.select {
	width: 100%; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px;
	background: var(--bg); color: var(--text); font: inherit; font-size: 15px;
}
.cheapest-link { margin: 8px 0 0; }
.conn { grid-template-columns: auto 1fr auto auto; }
.results { gap: 8px; }
.verdict { padding-bottom: 2px; }
.buy { display: grid; gap: 2px; margin-top: 0; padding: 11px 14px; text-align: left; }
.buy-main { display: flex; justify-content: space-between; gap: 12px; font-size: 16px; }
.buy-sub { font-size: 13px; font-weight: 500; opacity: .9; }
.buy-done { display: inline-flex; align-items: center; gap: 2px; font-size: 13px; font-weight: 600; }
.buy.done { font-size: inherit; }
.links { align-items: baseline; }
.more summary {
	cursor: pointer; list-style: none; color: var(--muted); font-size: 14px;
	text-decoration: underline; text-underline-offset: 3px;
}
.more summary::-webkit-details-marker { display: none; }
.more[open] { flex-basis: 100%; }
.more .links { margin-top: 8px; }

/* ---------- Zug mit Wagen: Größe, Federung, Einfahrt ---------- */
.route { height: 36px; margin: 0 6px 0 4px; }
.route .rail, .route .fill { top: 25px; }
.dot { top: 22px; }
.dot.end { top: 20px; }
/* Die Zugspitze zeigt auf den Bahnhof, der Zug hängt dahinter. */
.train { top: 6px; width: 118px; height: 18.600px; margin-left: -116px; }
.train svg { animation: none; filter: drop-shadow(0 2px 2px rgba(0, 0, 0, .22)); }
.car { animation: sway 1100ms ease-in-out infinite; animation-delay: calc(var(--car) * 140ms); }
.scene { height: 40px; }
.scene .train {
	left: 50%; top: 2px; width: 196px; height: 31px; margin-left: -98px;
	animation: arrive 900ms var(--ease-out) both;
}
.wind i { right: calc(50% + 106px); }
.wind i:nth-child(1) { top: 9px; }
.wind i:nth-child(2) { top: 17px; }
.wind i:nth-child(3) { top: 25px; }
.empty .train { position: static; width: 164px; height: 26px; margin: 0 0 6px; animation: none; }
.empty .car { animation: none; }
@keyframes sway { 50% { transform: translateY(-.700px); } }
@keyframes arrive { from { transform: translateX(-70%); opacity: 0; } }

/* ---------- Feinschliff: ruhige, einheitliche Oberfläche ---------- */
.panel { width: min(400px, calc(100vw - 24px)); border-radius: 16px; }
.head { padding: 14px 10px 8px 18px; }
.head h2 { font-size: 16px; font-weight: 650; letter-spacing: -.01em; }
.icon-btn { width: 36px; height: 36px; }
.body { padding: 6px 18px 18px; gap: 12px; }

.select {
	appearance: none; height: 44px; padding: 0 38px 0 14px; font-weight: 600; cursor: pointer;
	background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%237b8794' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
	background-repeat: no-repeat; background-position: right 12px center; background-size: 18px;
	transition: border-color 150ms ease, box-shadow 150ms ease;
}
.select:focus-visible { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent); }
.cheapest-link { font-size: 13px; }

.conn {
	min-height: 52px; margin: 0 -8px; padding: 0 8px; width: calc(100% + 16px);
	border-bottom: 0; border-radius: 10px; box-shadow: 0 1px 0 var(--line);
	transition: background-color 140ms ease;
}
.conn.active { box-shadow: 0 1px 0 var(--line); }
.all-btn { justify-self: end; margin-top: 12px; }
.link-btn, .all-btn, .link-toggle, .more summary { font-size: 13px; text-decoration: none; }

.status { gap: 2px; padding-top: 8px; }
.status-text { font-size: 14px; font-weight: 600; }
.verdict strong { font-size: 17px; font-weight: 650; }
.buy { border-radius: 12px; }
.pause-bar {
	display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
	padding: 10px 12px; border-radius: 10px; background: var(--warn-bg); color: var(--warn-text);
	font-size: 13px; font-weight: 600;
}
.pause-bar .link-btn { color: inherit; text-decoration: underline; text-underline-offset: 3px; }
@media (hover: hover) and (pointer: fine) {
	.conn:hover { background: var(--surface); }
	.more summary:hover { color: var(--accent); }
}

/* ---------- Meldungen: Symbol, Überschrift, ein Satz ---------- */
.alert {
	display: grid; grid-template-columns: auto 1fr; gap: 12px; align-items: start;
	padding: 12px 14px; border-radius: 12px; background: var(--warn-bg); color: var(--warn-text);
}
.alert-icon {
	display: grid; place-items: center; flex: none; width: 32px; height: 32px; border-radius: 50%;
	background: color-mix(in srgb, currentColor 14%, transparent);
}
.alert-body { display: grid; gap: 2px; min-width: 0; padding-top: 1px; }
.alert-body strong { font-size: 14px; font-weight: 650; }
.alert-body span { font-size: 13px; line-height: 1.4; }
.alert-action {
	justify-self: start; margin-top: 8px; padding: 7px 12px; border: 0; border-radius: 8px;
	background: var(--warn-text); color: var(--warn-bg); font-size: 13px; font-weight: 650;
	transition: transform 140ms var(--ease-out), opacity 140ms ease;
}
.alert-action:active { transform: scale(.97); }
.conns .alert { margin: 8px 0; }
/* Pause, die von selbst endet: kein Alarm, nur Bescheid geben */
.alert.wait-box { background: var(--surface); color: var(--text); border: 1px solid var(--line); }
.wait-box .alert-icon { color: var(--accent); }
.wait-box .alert-body span { color: var(--muted); }
.wait-box .link-btn { justify-self: start; margin-top: 6px; font-size: 13px; }
.pause-bar { align-items: center; justify-content: flex-start; padding: 8px 12px 8px 8px; }
.pause-bar .alert-icon { width: 28px; height: 28px; }
.pause-bar .link-btn { margin-left: auto; }
@media (hover: hover) and (pointer: fine) { .alert-action:hover { opacity: .88; } }

/* ---------- Ergebnis direkt neben der Fahrt auf bahn.de ---------- */
/* Liegt über der Seite, schiebt also nichts nach unten. Eigene Farben und Schrift des Addons,
   kein Nachbau des DB-Designs. Die Seite ist immer hell, also bleibt auch das hier hell. */
.pop {
	position: absolute; z-index: 2147483645; display: grid;
	max-width: calc(100vw - 24px); background: var(--bg); color: var(--text); border: 1px solid var(--line);
	border-radius: 14px; box-shadow: var(--shadow);
	transform-origin: top right; animation: pop-in 200ms var(--ease-out);
}
.pop[data-side="right"] { transform-origin: top left; }
@keyframes pop-in { from { opacity: 0; transform: scale(.97) translateY(-4px); } }
@media (prefers-color-scheme: dark) {
	.pop {
		--bg: #ffffff; --surface: #f3f5f8; --raised: #ffffff; --text: #111827; --muted: #4b5563;
		--line: #d9dee5; --accent: #2442b8; --accent-strong: #1b3293; --on-accent: #ffffff;
		--good: #2442b8; --good-bg: #eef1fb; --warn-bg: #fff4d6; --warn-text: #5a3e00;
		--error: #b3261e; --error-bg: #fde9e7; --error-text: #8a1c1c;
		--shadow: 0 0 0 1px rgba(17, 24, 39, .06), 0 16px 40px -12px rgba(17, 24, 39, .28);
	}
}
/* Weißer Kopf mit feiner Linie statt Farbfläche: Das Fenster ordnet sich der Seite unter. */
.pop { overflow: clip; border: 0; border-radius: 12px; box-shadow: var(--shadow); }
.pop-head {
	display: flex; align-items: center; gap: 10px; padding: 10px 6px 10px 14px;
	border-bottom: 1px solid var(--line);
}
.pop-head .badge {
	display: grid; place-items: center; flex: none; width: 26px; height: 26px; border-radius: 6px;
	background: var(--accent); color: var(--on-accent);
}
.pop-head .badge svg { width: 15px; height: 15px; }
.pop-title { flex: 1; display: grid; gap: 1px; min-width: 0; }
.pop-eyebrow { font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pop-title strong {
	font-size: 14px; font-weight: 650; color: var(--text);
	white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums;
}
.pop-head .icon-btn { width: 32px; height: 32px; border-radius: 8px; }
.pop-body { padding: 14px; }
/* Etwas Rand nach außen, damit das Abschneiden für den Zug keine Buchstaben anknabbert. */
.pop .status { margin: 0 -4px; padding: 0 4px; background: transparent; }
.pop .verdict:not(.good) { padding: 0; }

/* ---------- Ergebnis: großer Betrag, gezeichnete Aufteilung ---------- */
/* Wie ein Beleg: Betrag groß, alter Preis daneben, Ersparnis als Satz – ohne Pillen und Verläufe. */
.win { display: grid; gap: 0; padding: 0 0 4px; }
.win-label { font-size: 13px; color: var(--muted); }
.win-row { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.win-big { font-size: 28px; line-height: 1.2; font-weight: 700; letter-spacing: -.015em; color: var(--text); }
.win-old { font-size: 14px; color: var(--muted); }
.win-badge {
	font-size: 14px; font-weight: 650; color: var(--good);
	animation: fade-in 300ms ease 600ms both;
}
.win-sub { margin-top: 2px; font-size: 13px; color: var(--muted); }
@keyframes fade-in { from { opacity: 0; } }

/* Gezeichnete Aufteilung: eine Linie, ein Haltepunkt, zwei Abschnitte in zwei Blautönen. */
.split { position: relative; display: grid; margin: 14px 0 2px; padding: 22px 0 0; }
.split-mid {
	position: absolute; top: 0; transform: translateX(-50%);
	font-size: 12px; font-weight: 600; color: var(--text);
	white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
	animation: fade-in 260ms ease 380ms both;
}
.split-seg { display: grid; gap: 8px; min-width: 0; color: var(--accent); }
.split-seg.alt { color: color-mix(in srgb, var(--accent) 45%, var(--bg)); }
.split-seg i {
	position: relative; height: 3px; background: currentColor;
	transform-origin: left center; animation: draw 420ms var(--ease-out) both; animation-delay: var(--delay, 0ms);
}
/* Endpunkte: Start und Ziel hohl, jeder Teilungsbahnhof ausgefüllt. */
.split-seg.start i::before, .split-seg.end i::after, .split-seg.cut i::after {
	content: ""; position: absolute; top: 50%; width: 9px; height: 9px; margin-top: -4.500px;
	border-radius: 50%; background: var(--bg); border: 2px solid currentColor; box-sizing: border-box;
}
.split-seg.start i::before { left: 0; }
.split-seg.end i::after { right: 0; }
.split-seg.cut i::after {
	right: -5.500px; z-index: 1; width: 11px; height: 11px; margin-top: -5.500px;
	background: var(--text); border-color: var(--bg); border-width: 2px;
}
.split-seg:not(.start):not(.end) .split-price { justify-items: center; text-align: center; }
.split-seg.end:not(.start) .split-price { justify-items: end; text-align: right; }
.split-price { display: grid; gap: 1px; color: var(--text); font-size: 14px; font-weight: 650; }
.split-price small { font-size: 12px; font-weight: 400; color: var(--muted); }
@keyframes draw { from { transform: scaleX(0); } }

/* ---------- Gut lesbar: Links sehen nach Links aus, Nebentexte bleiben kräftig genug ---------- */
.link-btn, .all-btn, .link-toggle, .more summary { color: var(--accent-strong); font-weight: 600; }
.link-btn:disabled, .all-btn:disabled { color: var(--muted); }
.head small, .meta, .verdict span, .hint-line { color: var(--muted); }
.head small { font-size: 13px; }
.conn { box-shadow: 0 1px 0 var(--line); }
.conn .go { color: var(--text); opacity: .7; }
.input, .select { border-color: var(--line); }

/* ---------- Beide Tickets auf einmal ---------- */
.buy.both .buy-sub { font-weight: 500; }
.buy.both[disabled] { cursor: progress; opacity: .8; }
.buy.secondary .buy-sub { opacity: 1; color: var(--muted); }
.buy.secondary { border-color: var(--line); }
.buy.secondary.done .buy-sub { color: inherit; }

/* ---------- Ruhiges Erscheinungsbild: flache Flächen, kleine Radien, eine Akzentfarbe ---------- */
.panel { border-radius: 12px; }
.launcher {
	border-radius: 12px;
	box-shadow: 0 1px 2px rgba(17, 24, 39, .2), 0 10px 24px -10px rgba(17, 24, 39, .45);
}
.launcher.has { border-radius: 12px; }
.primary, .buy { border-radius: 8px; }
.input, .select, .switch, .seg { border-radius: 8px; }
.seg .thumb { border-radius: 6px; }
.text-btn { border-radius: 6px; }
h3 { margin: 6px 0 -2px; font-size: 13px; font-weight: 600; letter-spacing: 0; text-transform: none; }
.tag { padding: 0; border-radius: 0; background: transparent; font-weight: 650; }
.detected { border-radius: 8px; }

/* Fortschritt: Bahnhof x von y links, geschätzte Restzeit rechts. */
.status-meta {
	display: flex; justify-content: space-between; gap: 12px; margin-top: 2px;
	font-size: 12.5px; color: var(--muted);
}
.status-meta .status-count { font-size: inherit; }
.eta { color: var(--text); font-weight: 600; }
.buy b { font-weight: 650; }

/* Lange Bahnhofsnamen kürzen statt das Fenster zu verbreitern. */
.status-text { min-width: 0; }
.status-row .link-btn, .eta { flex: none; }
.status, .detail, .results { grid-template-columns: minmax(0, 1fr); }

/* Bester Fund während der Suche */
.status .found { display: block; margin-top: 6px; font-size: 13px; font-weight: 400; color: var(--text); }
.status .found b { font-weight: 650; color: var(--good); }

/* Spartipps unter dem Ergebnis: ruhig, ohne eigene Fläche */
.tips { display: grid; gap: 8px; padding-top: 12px; border-top: 1px solid var(--line); }
.tips-title { font-size: 12px; font-weight: 650; letter-spacing: .02em; color: var(--muted); }
.tip {
	display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 8px; align-items: start;
	font-size: 13px; line-height: 1.4; color: var(--text);
}
.tip svg { margin-top: 1px; color: var(--accent); }
.tip b { font-weight: 650; }
.tip .link-btn { white-space: nowrap; }

/* Anschlussrisiko: blau = sitzen bleiben, bernstein = Umstieg mit getrennten Tickets */
.risk {
	display: grid; grid-template-columns: auto 1fr; gap: 8px; align-items: start;
	padding: 9px 11px; border-radius: 8px; font-size: 13px; line-height: 1.4;
}
.risk svg { margin-top: 1px; }
.risk b { font-weight: 650; }
.risk.safe { background: var(--good-bg); color: var(--text); }
.risk.safe svg { color: var(--good); }
.risk.care { background: var(--warn-bg); color: var(--warn-text); }
.buy-main { font-size: 15px; }
.buy .buy-sub, .buy.both .buy-sub { font-size: 13px; font-weight: 400; }
.route .rail { height: 2px; background: var(--line); }
.dot { width: 7px; height: 7px; margin-left: -3.500px; top: 22.500px; border-width: 1.500px; background: var(--bg); }
.dot.end { width: 9px; height: 9px; margin-left: -4.500px; top: 21.500px; }
.dot.hit { transform: scale(1.35); }

/* Zug: etwas höher (neue Zeichnung), Räder drehen, Wagen federn kaum merklich. */
.train { top: 4.500px; height: 19.400px; }
.train svg { filter: drop-shadow(0 1.500px 1.500px rgba(17, 24, 39, .22)); }
.scene .train { height: 32.200px; }
.empty .train { height: 27px; }
.car { animation: sway 1300ms ease-in-out infinite; animation-delay: calc(var(--car) * 160ms); }
.wheel { transform-box: fill-box; transform-origin: center; animation: roll 700ms linear infinite; }
.empty .wheel { animation: none; }
.lamp-glow { animation: glow 2.400s ease-in-out infinite; }
@keyframes sway { 50% { transform: translateY(-.450px); } }
@keyframes roll { to { transform: rotate(360deg); } }
@keyframes glow { 50% { opacity: .12; } }

/* ---------- Übersichtliche Ergebniskarte ----------
   Preis groß, darunter die Linie, ein Satz zum Risiko, die Tickets als Liste, ein Knopf.
   Alles Weitere steht eingeklappt in einer Zeile am Ende. */
.pop .results { gap: 14px; }
.win { gap: 2px; padding: 0; }
.split { margin: 10px 0 0; padding-top: 20px; }
.split-seg { gap: 0; }
.win-sub { margin-top: 6px; color: var(--warn-text); }

.risk { padding: 0; background: none; font-size: 13px; line-height: 1.4; gap: 6px; align-items: start; }
.risk svg { margin-top: 2px; }
.risk.safe { background: none; color: var(--muted); }
.risk.care { padding: 8px 10px; border-radius: 8px; }
.risk.ok { background: none; color: var(--muted); }
.risk.ok svg { color: var(--accent); }
.risk.ok b { color: var(--text); }
.safer { display: flex; gap: 8px; align-items: center; width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--text); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.safer svg { flex: none; color: var(--accent); }
.safer b { font-weight: 650; }
.safer:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.choices { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 6px; }
.choice { display: grid; gap: 1px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; background: var(--raised); color: var(--text); font: inherit; text-align: left; cursor: pointer; transition: border-color 150ms ease, transform 120ms cubic-bezier(0.23, 1, 0.32, 1); }
.choice:active { transform: scale(0.98); }
.choice[aria-pressed="true"] { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); cursor: default; }
.choice:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.choice-name { font-size: 12px; font-weight: 650; color: var(--muted); }
.choice[aria-pressed="true"] .choice-name { color: var(--accent); }
.choice-price { font-size: 15px; font-weight: 700; }
.choice-sub { font-size: 11.5px; line-height: 1.3; color: var(--muted); overflow-wrap: anywhere; }
.beyond-note { font-size: 12px; line-height: 1.4; color: var(--muted); }
@media (prefers-reduced-motion: reduce) { .choice { transition: none; } }

.tlist { display: grid; gap: 10px; }
.trows { display: grid; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.trow {
	display: grid; grid-template-columns: auto minmax(0, 1fr) auto 16px; gap: 10px; align-items: center;
	width: 100%; margin: 0; padding: 10px 12px; border: 0; background: var(--bg); color: var(--text);
	font: inherit; text-align: left; cursor: pointer;
	transition: background-color 140ms ease;
}
.trow + .trow { border-top: 1px solid var(--line); }
.trow.covered { cursor: default; color: var(--muted); }
.trow:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.trow-no {
	display: grid; place-items: center; width: 20px; height: 20px; border-radius: 6px;
	background: var(--accent); color: var(--on-accent); font-size: 12px; font-weight: 700;
}
.trow-no.alt { background: color-mix(in srgb, var(--accent) 45%, var(--bg)); }
.trow-text { display: grid; gap: 1px; min-width: 0; }
.trow-text b { overflow: hidden; font-size: 14px; font-weight: 600; white-space: nowrap; text-overflow: ellipsis; }
.trow-text span { font-size: 12.5px; color: var(--muted); }
.trow-price { font-size: 15px; font-weight: 650; }
.trow-go { display: grid; place-items: center; color: var(--muted); }
.trow.done .trow-go { color: var(--good); }
.tlist .buy.both { min-height: 42px; margin: 0; padding: 10px 14px; }
.tlist .buy.both .buy-main { justify-content: center; gap: 8px; font-size: 15px; }
.tlist .buy.both .buy-main svg { margin: 0; }
.tlist .hint-line { margin: 0; font-size: 13px; }

.foot-links { gap: 6px 16px; padding-top: 12px; border-top: 1px solid var(--line); }
.foot-links .link-btn, .foot-links summary { font-size: 13px; }
.tips { display: grid; gap: 10px; margin-top: 10px; padding: 0; border: 0; }
@media (hover: hover) and (pointer: fine) {
	.trow:not(.covered):hover { background: var(--surface); }
	.trow:not(.covered):hover .trow-go { color: var(--accent); }
}
@media (prefers-reduced-motion: reduce) { .trow { transition: none; } }

/* Weniger Bewegung: Positionswechsel entfallen, Ein- und Ausblenden bleibt. */
@media (prefers-reduced-motion: reduce) {
	.pop, .split-seg i, .split-mid, .win-badge, .wheel, .lamp-glow { animation: none; }
	.panel, .panel.open { transform: none; transition: opacity 160ms ease, visibility 0s; }
	.panel:not(.open) { transition: opacity 160ms ease, visibility 0s linear 160ms; }
	.launcher.away { transform: none; }
	.launcher.has { animation: none; }
	.conn .go { transition: none; }
	.enter { animation-name: fade; }
	.train svg, .ties, .wind i, .bar, .car, .scene .train { animation: none; }
	.input.shake { animation: none; }
	.train-lane, .route .fill, .fold, .seg .thumb, .chev, .switch i::after, .dot { transition-duration: 0ms; }
	@keyframes fade { from { opacity: 0; } }
}
`;

	// ------------------------------------------------------------- Bausteine

	/** Umschalter mit gleitender Markierung statt Auswahlliste. */
	function segmented(name, choices) {
		const thumb = el("span", { class: "thumb" });
		const node = el("div", { class: "seg", role: "radiogroup", style: `--n:${choices.length}` }, thumb);
		const inputs = choices.map(([value, label]) => {
			const input = el("input", { type: "radio", name, value });
			node.append(el("label", {}, [input, el("span", { text: label })]));
			return input;
		});
		const sync = () => {
			const index = Math.max(0, inputs.findIndex((input) => input.checked));
			thumb.style.transform = `translateX(${index * 100}%)`;
		};
		node.addEventListener("change", sync);

		return {
			node,
			get value() {
				return (inputs.find((input) => input.checked) ?? inputs[0]).value;
			},
			set value(next) {
				(inputs.find((input) => input.value === next) ?? inputs[0]).checked = true;
				sync();
			},
		};
	}

	const host = el("div", { id: "split-ticket-host" });
	const shadow = host.attachShadow({ mode: "open" });
	const root = el("div", { class: "root" });
	shadow.append(el("style", { text: STYLES }), root);

	const linkInput = el("input", {
		class: "input",
		type: "text",
		placeholder: "Link aus „Teilen“ einfügen",
		autocomplete: "off",
		spellcheck: "false",
	});
	const linkHelp = el("p", { class: "help", "aria-live": "polite" });
	const bahnCard = segmented("bahncard", [
		["none", "Keine"],
		["25", "BC 25"],
		["50", "BC 50"],
	]);
	const travelClass = segmented("klasse", [
		["2", "2. Klasse"],
		["1", "1. Klasse"],
	]);
	const ageInput = el("input", {
		class: "input",
		type: "number",
		min: "0",
		max: "120",
		placeholder: "optional",
		inputmode: "numeric",
	});
	const ticketCheck = el("input", { type: "checkbox" });
	// Ab welcher Ersparnis sich mehrere Tickets lohnen. Kleinere Funde bleiben unerwähnt.
	const minSaving = segmented("ersparnis", [
		["0", "Jede"],
		["5", "ab 5 €"],
		["10", "ab 10 €"],
		["10%", "ab 10 %"],
	]);
	const tallyLine = el("p", { class: "foot", hidden: "" });
	// Fester Abstand zwischen zwei Anfragen an bahn.de. Größer = langsamer, aber seltener abgelehnt.
	const requestGap = segmented("abstand", [
		["1.5", "1,5 s"],
		["3", "3 s"],
		["5", "5 s"],
	]);
	// Die Suche endet, sobald voraussichtlich höchstens noch so viel zu holen ist.
	const stopGain = segmented("feinsuche", [
		["0", "Nie"],
		["1", "unter 1 €"],
		["2", "unter 2 €"],
		["5", "unter 5 €"],
	]);

	const startLabel = el("span", { text: "Split-Sparpreis suchen" });
	const startSpinner = el("span", { class: "spinner", hidden: "" });
	const startButton = el("button", { class: "primary", type: "submit" }, [startSpinner, startLabel]);

	// Erkannte Suche und ihre Verbindungen – so muss niemand einen Link kopieren.
	const detectedTitle = el("strong");
	const detectedSub = el("span", { class: "sub" });
	const detectedBox = el("div", { class: "detected", hidden: "" }, [
		el("small", {}, [icon(ICON.check, 14), "Suche erkannt"]),
		detectedTitle,
		detectedSub,
	]);
	const connList = el("div", { class: "conns" });
	const bestBanner = el("div", { class: "note good", hidden: "" });
	const dayTitle = el("strong");
	const daySub = el("span");
	const daySelect = el("select", {
		class: "select",
		"aria-label": "Tageszeit",
		onchange: () => {
			if (controller || batch) {
				daySelect.value = String(activeSlot);
				return;
			}
			activeSlot = Number(daySelect.value);
			showSlot();
		},
	});
	const cheapestLink = el("button", {
		class: "link-btn cheapest-link",
		type: "button",
		onclick: () => {
			if (controller || batch || cheapestSlot === activeSlot) return;
			activeSlot = cheapestSlot;
			showSlot();
		},
	});
	const dayBox = el("div", { class: "day", hidden: "" }, [daySelect, cheapestLink]);
	const allButton = el("button", {
		class: "text-btn all-btn",
		type: "button",
		hidden: "",
		onclick: () => checkAll(),
	});
	// Erklärt die Bedienung – verschwindet für immer nach der ersten Prüfung.
	const hintLine = el("p", {
		class: "hint-line",
		hidden: "",
		text: "Wähle eine Fahrt – das Addon sucht den günstigsten Preis mit Teil-Tickets.",
	});
	chrome.storage.local.get("seenHint").then(({ seenHint }) => {
		hintLine.hidden = Boolean(seenHint);
	});

	const connBox = el("div", { class: "field", hidden: "" }, [
		dayBox,
		hintLine,
		connList,
		allButton,
	]);
	const emptyHint = el("div", { class: "empty" }, [
		el("div", { class: "train" }, trainDrawing()),
		el("strong", { text: "Suche auf bahn.de eine Verbindung" }),
		el("span", {
			text: "Das Addon erkennt deine Suche automatisch und zeigt, wo Teil-Tickets günstiger sind.",
		}),
	]);

	// Die Einstellungen kommen meist schon aus der Suche – eingeklappt reicht eine Zeile.
	const settingsSummary = el("span", { class: "title" });
	const settingsFold = el("div", { class: "fold" });
	const settingsHead = el(
		"button",
		{
			class: "settings-head",
			type: "button",
			onclick: () => setSettingsOpen(!settingsWrap.classList.contains("open")),
		},
		[
			el("span", {}, [el("span", { class: "sub", text: "Einstellungen" }), settingsSummary]),
			el("span", { class: "chev" }, icon(ICON.chevron, 18)),
		]
	);
	const settingsWrap = el("div", { class: "settings open", hidden: "" }, [settingsFold]);
	const linkSection = el("div", { class: "link-section" }, [
		el("label", { class: "field" }, [
			el("span", { text: "Link zur Verbindung" }),
			linkInput,
			linkHelp,
		]),
		startButton,
	]);
	const linkToggle = el("button", {
		class: "link-toggle",
		type: "button",
		hidden: "",
		onclick: () => {
			manualLink = !manualLink;
			showSearch();
			if (manualLink) linkInput.focus();
		},
	});

	const protectCheck = el("input", { type: "checkbox" });
	protectCheck.checked = DEFAULT_SETTINGS.protect;
	const protectHint = el("p", {
		class: "foot",
		hidden: "",
		text: "Ausgeschaltet auf eigene Verantwortung: Lehnt bahn.de ab, kann jeder weitere Versuch die Sperre verlängern.",
	});
	const delayCheck = el("input", { type: "checkbox" });
	delayCheck.checked = DEFAULT_SETTINGS.showDelays;

	// Updates: Den Vergleich mit GitHub macht der Hintergrunddienst (background.js) und legt
	// das Ergebnis im Speicher ab; hier wird es nur angezeigt.
	const RELEASE_URL = "https://github.com/Cosmic-Game-studios/gleisfuchs#aktualisieren";
	const VERSION = chrome.runtime.getManifest?.().version ?? "";
	const updateCheck = el("input", { type: "checkbox" });
	updateCheck.checked = DEFAULT_SETTINGS.updateCheck;
	const updateLine = el("p", { class: "foot" });
	const newerThan = (a, b) => {
		const [x, y] = [a, b].map((v) => String(v ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0));
		for (let i = 0; i < Math.max(x.length, y.length); i++) {
			if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
		}
		return false;
	};
	function showUpdate(state) {
		const act = (label, onclick) => el("button", { type: "button", class: "link-btn", text: label, onclick });
		if (state?.ready) {
			// Die neue Fassung liegt schon im Ordner: ein Klick lädt Addon und Seite neu.
			updateLine.replaceChildren(
				`Version ${state.ready} liegt bereit. `,
				act("Jetzt aktivieren", () => chrome.runtime.sendMessage({ type: "split-ticket:apply-update" }).catch(() => {}))
			);
		} else if (state?.latest && newerThan(state.latest, VERSION)) {
			updateLine.replaceChildren(
				`Version ${state.latest} ist auf GitHub verfügbar (du hast ${VERSION}). `,
				el("a", { href: RELEASE_URL, target: "_blank", rel: "noopener noreferrer", text: "So aktualisierst du" })
			);
		} else {
			const checked = state?.checkedAt && updateCheck.checked ? ` · zuletzt geprüft ${clock(state.checkedAt)} Uhr` : "";
			updateLine.replaceChildren(
				`Version ${VERSION}${state?.latest ? " · aktuell" : ""}${checked}. `,
				...(updateCheck.checked
					? [act("Jetzt prüfen", async () => {
							updateLine.textContent = "Prüfe …";
							const answer = await chrome.runtime.sendMessage({ type: "split-ticket:check-update" }).catch(() => null);
							showUpdate(answer?.state ?? null);
						})]
					: [])
			);
		}
	}
	chrome.storage.local.get("update").then(({ update }) => showUpdate(update)).catch(() => {});
	chrome.storage.onChanged?.addListener((changes) => {
		if (changes.update) showUpdate(changes.update.newValue);
	});

	settingsFold.append(
		el("div", {}, [
			el("div", { class: "settings-body" }, [
				el("div", { class: "field" }, [el("span", { text: "BahnCard" }), bahnCard.node]),
				el("div", { class: "field" }, [el("span", { text: "Klasse" }), travelClass.node]),
				el("div", { class: "pair" }, [
					el("label", { class: "field" }, [el("span", { text: "Alter" }), ageInput]),
					el("label", { class: "switch" }, ["Deutschlandticket", ticketCheck, el("i")]),
				]),
				el("div", { class: "field" }, [el("span", { text: "Teilung zeigen bei Ersparnis" }), minSaving.node]),
				el("div", { class: "field" }, [el("span", { text: "Suche früher beenden, wenn noch zu holen wäre" }), stopGain.node]),
				el("div", { class: "field" }, [el("span", { text: "Abstand zwischen Anfragen" }), requestGap.node]),
				el("label", { class: "switch" }, ["Typische Verspätung auf bahn.de zeigen", delayCheck, el("i")]),
				el("label", { class: "switch" }, ["Schutzpause, wenn bahn.de ablehnt", protectCheck, el("i")]),
				protectHint,
				el("label", { class: "switch" }, ["Auf GitHub nach Updates sehen", updateCheck, el("i")]),
				updateLine,
				tallyLine,
				linkToggle,
				el("p", {
					class: "foot",
					text: "Inoffiziell, nicht von der Deutschen Bahn. Preise ohne Gewähr. Bei mehreren Tickets gelten die Fahrgastrechte je Ticket.",
				}),
			]),
		])
	);

	const form = el(
		"form",
		{
			novalidate: "",
			onsubmit: (event) => {
				event.preventDefault();
				run();
			},
			onchange: onSettingsChange,
		},
		[
			emptyHint,
			settingsWrap,
			connBox,
			linkSection,
		]
	);

	// Fortschritt: ein Zug fährt die Strecke ab, jeder Punkt ist ein geprüfter Bahnhof.
	const statusText = el("span", { class: "status-text" });
	const statusCount = el("span", { class: "status-count num" });
	const routeFill = el("div", { class: "fill" });
	const trainLane = el("div", { class: "train-lane" }, el("div", { class: "train" }, trainDrawing()));
	const route = el("div", { class: "route" });
	const foundText = el("span", { class: "found", "aria-live": "polite" });
	const etaText = el("span", { class: "eta num", "aria-live": "off" });
	// Bester Fund bisher: Der Preis steht schon da, während die Suche weiterläuft.
	foundText.hidden = true;
	const statusBox = el("div", { class: "status", hidden: "" }, [
		el("div", { class: "status-row" }, [
			statusText,
			el("button", {
				class: "link-btn",
				type: "button",
				text: "Abbrechen",
				onclick: () => controller?.abort(),
			}),
		]),
		route,
		el("div", { class: "status-meta" }, [statusCount, etaText]),
		foundText,
	]);
	const results = el("div", { class: "results" });
	const detail = el("div", { class: "detail" }, [statusBox, results]);
	const pauseText = el("span", { class: "num" });
	const pauseBar = el("div", { class: "pause-bar", hidden: "", role: "status" }, [
		el("span", { class: "alert-icon" }, icon(ICON.clock, 16)),
		pauseText,
		el("button", {
			class: "link-btn",
			type: "button",
			text: "Jetzt versuchen",
			onclick: () => {
				// Einmaliges Überspringen; lehnt bahn.de erneut ab, beginnt die nächste Stufe.
				pause.until = 0;
				savePause();
				tick();
			},
		}),
	]);
	const body = el("div", { class: "body" }, [
		pauseBar,
		form,
		detail,
	]);

	// Kopfzeile: die erkannte Strecke ist der Titel, alles Weitere steckt hinter Symbolen.
	const headTitle = el("h2", { text: "Gleisfuchs" });
	const headSub = el("small");
	const settingsButton = el(
		"button",
		{
			class: "icon-btn settings-btn",
			type: "button",
			"aria-label": "Einstellungen",
			"aria-expanded": "false",
			onclick: () => setSettingsOpen(settingsWrap.hidden),
		},
		icon(ICON.settings, 18)
	);
	const headText = el("div", { class: "head-text" }, [headTitle, headSub]);

	const panel = el(
		"aside",
		{ class: "panel", role: "dialog", "aria-label": "Gleisfuchs", inert: "", tabindex: "-1" },
		[
			el(
				"div",
				{ class: "head" },
				[
					headText,
					settingsButton,
					el(
						"button",
						{
							class: "icon-btn close-btn",
							type: "button",
							"aria-label": "Schließen",
							onclick: () => toggle(false),
						},
						icon(ICON.close, 18)
					),
				]
			),
			body,
		]
	);

	const launcher = el(
		"button",
		{
			class: "launcher",
			type: "button",
			title: "Gleisfuchs – günstiger mit Teil-Tickets",
			"aria-label": "Gleisfuchs öffnen",
			onclick: () => toggle(true),
		},
		[icon(ICON.ticket, 20), el("span", { class: "launcher-label", text: "Gleisfuchs", hidden: "" })]
	);

	// Prüfung und Ergebnis zu einer Fahrt der bahn.de-Liste: direkt daneben, über der Seite.
	const popTitle = el("strong");
	const popBody = el("div", { class: "pop-body" });
	const pop = el("section", { class: "pop", role: "dialog", "aria-label": "Gleisfuchs", hidden: "" }, [
		el("div", { class: "pop-head" }, [
			el("span", { class: "badge" }, icon(ICON.ticket, 17)),
			el("div", { class: "pop-title" }, [
				el("small", { class: "pop-eyebrow", text: "Gleisfuchs · Addon, nicht von der Deutschen Bahn" }),
				popTitle,
			]),
			el(
				"button",
				{
					class: "icon-btn",
					type: "button",
					"aria-label": "Schließen",
					onclick: () => setDetailOpen(false),
				},
				icon(ICON.close, 18)
			),
		]),
		popBody,
	]);
	pop.addEventListener("keydown", (event) => {
		if (event.key === "Escape") setDetailOpen(false);
	});

	root.append(launcher, panel, pop);
	document.documentElement.append(host);

	// -------------------------------------------------------------- Verhalten

	let controller = null;
	// Wo Fortschritt und Ergebnis stehen: "panel" (im Fenster am Rand) oder "page" (direkt
	// neben der Fahrt in der bahn.de-Liste, angetippt über ihren Knopf).
	let detailHome = "panel";
	let popAnchor = null; // Knopf in der bahn.de-Liste, neben dem das Ergebnis steht
	let dots = [];
	let foundCount = 0;
	let search = null; // erkannte Suche aus der Adresse
	let searchKey = "";
	let loadedKey = ""; // Suche + Einstellungen, für die die Liste geladen ist
	let listToken = 0;
	let connections = [];
	let manualLink = false;
	let reloadTimer = 0;
	let lastRun = null; // für "übrige Bahnhöfe prüfen"
	// Angehaltene Suche, die nach der Pause von selbst weiterläuft. Was schon geholt war, bleibt
	// gemerkt: Weiter geht es also dort, wo bahn.de abgelehnt hat – nicht von vorn.
	let resume = null; // { kind, until, source, opts, conn, maxSplitPoints, multi, batch }
	let resumeTries = 0; // Versuche in Folge für dieselbe Fahrt
	let resumeFor = null;
	const MAX_RESUME_TRIES = 3;

	/** Ab wann die angehaltene Suche weiterlaufen darf. */
	const resumeTime = () => (!resume ? 0 : resume.kind === "limit" ? resume.until : Math.max(resume.until, pause.until));

	/** Merkt eine angehaltene Suche zum Weitermachen vor. Antwort: der Zeitpunkt oder 0. */
	function scheduleResume(guard, run) {
		if (!guard?.until || guard.kind === "blocked-off") return 0;
		const key = run.conn ?? run.source;
		// Nur echte Ablehnungen zählen; eine laufende Pause oder die eigene Obergrenze nicht.
		if (resumeFor !== key) resumeTries = 0;
		if (guard.kind === "blocked" || guard.kind === "unavailable") resumeTries += 1;
		resumeFor = key;
		// Lehnt bahn.de mehrmals hintereinander ab, lieber aufhören, als es weiter zu versuchen.
		if (resumeTries > MAX_RESUME_TRIES) {
			resume = null;
			return 0;
		}
		resume = { kind: guard.kind, until: guard.until, batch: false, ...run };
		return resumeTime();
	}

	function cancelResume() {
		resume = null;
		refreshChips();
	}

	/** Jede Sekunde aus tick(): Ist die Pause vorbei, geht die Suche von selbst weiter. */
	function maybeResume() {
		// Im Hintergrund-Tab nichts von selbst anfragen: erst, wenn man wieder hinschaut.
		if (!resume || controller || batch || document.hidden) return;
		if (Date.now() < resumeTime()) return;
		const run = resume;
		resume = null;
		if (run.batch) {
			checkAll();
			return;
		}
		if (run.conn) markActive(run.conn);
		start(run.source, run.opts, run.conn, run.maxSplitPoints, run.multi);
	}
	let batch = false; // "Alle prüfen" läuft
	let slots = []; // Zeitfenster des Tages mit ihren Verbindungen (leer = nur einfache Liste)
	let activeSlot = 0;
	let homeSlot = 0; // Zeitfenster, in dem die gesuchte Uhrzeit liegt
	let cheapestSlot = 0; // Tageszeit mit dem niedrigsten Preis
	let fastestMinutes = 0; // kürzeste Fahrzeit unter den geladenen Fahrten
	let inlineConn = null; // Verbindung, unter der Fortschritt und Ergebnis gerade stehen
	let stationText = ""; // aktueller Fortschrittstext (wird bei Wartezeiten überblendet)

	function setSettingsOpen(open) {
		settingsWrap.hidden = !open;
		settingsButton.setAttribute("aria-expanded", String(open));
	}

	function updateSummary() {
		const age = ageInput.value.trim();
		settingsSummary.textContent = [
			`${travelClass.value}. Klasse`,
			bahnCard.value === "none" ? "keine BahnCard" : `BahnCard ${bahnCard.value}`,
			age && `${age} Jahre`,
			ticketCheck.checked && "Deutschlandticket",
		]
			.filter(Boolean)
			.join(" · ");
	}

	/**
	 * Stellt Fortschritt und Ergebnis an die richtige Stelle: neben die Fahrt in der bahn.de-Liste,
	 * unter die Fahrt im Panel oder (bei einem eingefügten Link) unter das Formular.
	 */
	function placeDetail(conn) {
		const chip = detailHome === "page" && conn ? chipOf(conn) : null;
		if (chip) {
			inlineConn = conn;
			popAnchor = chip;
			popTitle.textContent = `${journeyTimes(conn.journey)} Uhr · ${trainNames(conn.journey)}`;
			popBody.append(detail);
		} else {
			detailHome = "panel";
			popAnchor = null;
			inlineConn = conn?.row?.isConnected ? conn : null;
			if (inlineConn) inlineConn.row.after(detail);
			else form.after(detail);
		}
		setDetailOpen(true);
	}

	/** Klappt die Details zu oder wieder auf; eine laufende Prüfung läuft dabei weiter. */
	function setDetailOpen(open) {
		const inPop = detail.parentNode === popBody;
		detail.hidden = !open;
		const showPop = open && inPop && Boolean(popAnchor?.isConnected);
		pop.hidden = !showPop;
		positionPop();
		markActive(open && !inPop ? inlineConn : null);
		inlineConn?.row?.setAttribute("aria-expanded", String(open && !inPop));
		refreshChips();
	}

	/**
	 * Neben die Zeile, wenn rechts genug Platz ist; sonst direkt unter die Zeile, links neben
	 * der Preisspalte. So bleibt die angetippte Fahrt ganz zu sehen, und die Knöpfe der
	 * folgenden Fahrten bleiben frei. Nur wenn es dafür zu eng ist, liegt es unter dem Preis.
	 */
	function positionPop() {
		if (pop.hidden) return;
		if (!popAnchor?.isConnected) {
			pop.hidden = true;
			refreshChips();
			return;
		}
		const viewport = document.documentElement.clientWidth;
		const width = Math.min(380, viewport - 24);
		// Auf "Angebot wählen" gilt die Überschrift als Zeile: so bleiben die Preiskacheln frei.
		const item = popAnchor.closest(ROW) ?? popAnchor.closest(OFFER_HEAD);
		const row = (item ?? popAnchor).getBoundingClientRect();
		const prices = (popAnchor.closest(ROW_SLOT) ?? popAnchor).getBoundingClientRect();
		let left;
		let top;
		if (viewport - row.right >= width + 24) {
			pop.dataset.side = "right";
			left = row.right + 12;
			top = row.top;
		} else {
			pop.dataset.side = "below";
			const besidePrices = prices.left - width - 12;
			left = besidePrices >= row.left ? besidePrices : row.right - width;
			left = Math.min(Math.max(12, left), viewport - width - 12);
			top = row.bottom - 6;
		}
		pop.style.width = `${width}px`;
		pop.style.left = `${Math.round(left + scrollX)}px`;
		pop.style.top = `${Math.round(top + scrollY)}px`;
	}
	addEventListener("resize", () => positionPop());

	// Ein Klick daneben schließt das Ergebnis (eine laufende Prüfung läuft weiter).
	document.addEventListener(
		"pointerdown",
		(event) => {
			if (pop.hidden) return;
			const path = event.composedPath();
			if (path.includes(host) || path.some((node) => node?.classList?.contains(CHIP))) return;
			setDetailOpen(false);
		},
		true
	);

	function toggle(open = !panel.classList.contains("open")) {
		panel.classList.toggle("open", open);
		panel.toggleAttribute("inert", !open);
		body.toggleAttribute("inert", !open);
		launcher.classList.toggle("away", open);
		showSearch();
		if (!open) {
			launcher.focus({ preventScroll: true });
			return;
		}

		// Auf einer geteilten Verbindung steht die ID schon in der Adresse.
		if (!linkInput.value && Core.parseVbid(location.href)) {
			linkInput.value = location.href;
			validateLink();
		}

		detect();
		if (search) {
			loadConnections();
			panel.focus({ preventScroll: true });
		} else {
			linkInput.focus({ preventScroll: true });
		}
	}

	// Escape schließt nur, wenn der Fokus im Panel liegt – bahn.de bleibt ungestört.
	panel.addEventListener("keydown", (event) => {
		if (event.key === "Escape") toggle(false);
	});

	function setHelp(kind, text) {
		linkHelp.className = `help ${kind}`;
		linkHelp.replaceChildren(...(kind === "ok" ? [icon(ICON.check, 14)] : []), text);
		linkInput.classList.toggle("invalid", kind === "bad");
	}

	function validateLink() {
		if (!linkInput.value.trim()) {
			setHelp("", "Auf bahn.de bei einer Verbindung „Teilen“ wählen und den Link kopieren.");
			return null;
		}
		const vbid = Core.parseVbid(linkInput.value);
		if (vbid) setHelp("ok", "Verbindung erkannt");
		else setHelp("", "Der Link muss „vbid=…“ enthalten.");
		return vbid;
	}
	linkInput.addEventListener("input", validateLink);
	validateLink();

	function readOptions() {
		const age = ageInput.value.trim();
		return {
			bahnCard: bahnCard.value === "none" ? null : Number(bahnCard.value),
			travelClass: Number(travelClass.value),
			age: age === "" ? null : Number(age),
			deutschlandTicket: ticketCheck.checked,
		};
	}

	/** Wie gut die Suche bisher gefragt hat – nur lokal gezählt. */
	function showTally() {
		const { searches, asked, used } = searchTally;
		tallyLine.hidden = searches === 0;
		tallyLine.textContent =
			`Bisher ${searches} ${searches === 1 ? "Suche" : "Suchen"}: ${asked} Teilstrecken angefragt, ` +
			`${used} davon im günstigsten Ergebnis.`;
	}

	function applyGap() {
		// Nie unter anderthalb Sekunden – auch nicht mit einem verstellten gespeicherten Wert.
		minGapMs = Math.max(1500, (Number(requestGap.value) || 3) * 1000);
	}

	function applyProtect() {
		protect = protectCheck.checked;
		protectHint.hidden = protect;
	}

	function saveSettings() {
		chrome.storage.local.set({
			settings: {
				bahnCard: bahnCard.value,
				travelClass: travelClass.value,
				age: ageInput.value,
				deutschlandTicket: ticketCheck.checked,
				showDelays: delayCheck.checked,
				protect: protectCheck.checked,
				updateCheck: updateCheck.checked,
				minSaving: minSaving.value,
				requestGap: requestGap.value,
				stopGain: stopGain.value,
			},
		});
		applyProtect();
		applyGap();
	}

	function onSettingsChange(event) {
		if (event.target === linkInput || event.target === daySelect) return;
		saveSettings();
		updateSummary();
		scheduleRows(); // Preise hängen von BahnCard, Klasse und Alter ab
		if (!search) return;
		// Preise hängen von den Einstellungen ab: Liste neu laden, aber nicht bei jedem Klick sofort.
		clearTimeout(reloadTimer);
		reloadTimer = setTimeout(loadConnections, 350);
	}

	bahnCard.value = DEFAULT_SETTINGS.bahnCard;
	travelClass.value = DEFAULT_SETTINGS.travelClass;
	minSaving.value = DEFAULT_SETTINGS.minSaving;
	requestGap.value = DEFAULT_SETTINGS.requestGap;
	stopGain.value = DEFAULT_SETTINGS.stopGain;

	// ------------------------------------------------------- Erkannte Suche

	function showSearch() {
		const has = Boolean(search);
		detectedBox.hidden = !has;
		connBox.hidden = !has;
		linkToggle.hidden = !has;
		emptyHint.hidden = has;
		linkSection.hidden = has && !manualLink;
		linkToggle.textContent = manualLink ? "Link-Eingabe ausblenden" : "Link einfügen";
		launcher.classList.toggle("has", has);
		// Nur das Symbol wäre auf einer Ergebnisseite leicht zu übersehen.
		launcher.querySelector(".launcher-label").hidden = !has;
		headTitle.textContent = has ? `${search.from.name} → ${search.to.name}` : "Split-Ticket";
		headSub.textContent = has
			? `${formatDate(search.when)} · ${search.arrivalSearch ? "an" : "ab"} ${formatTime(search.when)} Uhr`
			: "";
	}

	// ------------------------------------------ Knopf an jeder Fahrt der bahn.de-Liste
	// Jede Fahrt der Ergebnisliste bekommt einen kleinen Knopf des Addons – oben in der
	// Preisspalte, über der Seite liegend: Die Zeile wird dadurch nicht höher, nichts rutscht.
	// Ein Klick prüft genau diese Fahrt; das Ergebnis erscheint direkt daneben. Welche Fahrt
	// eine Zeile zeigt, liest das Addon aus den Antworten, die bahn.de selbst geladen hat.
	// Aufbau der Liste (Stand Dezember 2026):
	const ROW = ".reiseloesung__item";
	const ROW_SLOT = ".reiseloesung__item-right";
	const ROW_TIME = "time.reiseplan__uebersicht-uhrzeit-sollzeit";
	const ROW_TRAIN = ".test-verbindungsabschnittVisualisierung-verkehrsmittelText";
	const CHIP = "split-ticket-chip";

	// Eigene Farbe (Tiefblau statt DB-Rot) und eigenes Symbol: klar als Addon erkennbar.
	// Ruhig gehalten: flache Flächen, feine Kante, keine Verläufe, kein Glanz.
	// Vorher hell getönt, mit Ergebnis kräftig blau, ohne Vorteil nur grau umrandet.
	const CHIP_STYLES = `
:host { all: initial; }
.chip {
	--ease: cubic-bezier(0.23, 1, 0.32, 1);
	--blue: #2442b8; --blue-strong: #1b3293; --tint: #eef1fb; --edge: #c3cbef;
	position: relative; overflow: hidden;
	display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 11px 0 9px;
	border: 1px solid var(--edge); border-radius: 7px; background: var(--tint); color: var(--blue-strong);
	font: 600 12.5px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
	white-space: nowrap; font-variant-numeric: tabular-nums; cursor: pointer;
	transition: transform 140ms var(--ease), background-color 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease;
}
.chip:active { transform: scale(.97); }
.chip:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.badge { flex: none; display: grid; place-items: center; width: 14px; height: 14px; }
/* Nie breiter als die Preisspalte: lieber kürzen als über die Seite ragen */
.chip { max-width: 100%; }
.label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.badge svg { width: 14px; height: 14px; }
/* läuft: feine Linie unten zeigt, wie weit die Suche ist */
.meter { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: #dfe4f7; }
.meter i {
	position: absolute; inset: 0; background: var(--blue); transform-origin: left center; transform: scaleX(0);
	transition: transform 700ms var(--ease);
}
.running { background: #ffffff; }
.running .badge { animation: turn 1.1s linear infinite; }
/* gefunden: die einzige kräftige Fläche in der Liste */
.save { background: var(--blue); border-color: var(--blue); color: #ffffff; }
.celebrate { animation: land 420ms var(--ease); }
/* noch nicht geprüft, aber schon ein Fund aus geladenen Preisen: Umriss statt Fläche */
.hint { background: #ffffff; border-color: var(--blue); color: var(--blue-strong); }
/* angehalten, geht von selbst weiter: ruhig, kein Alarm */
.wait { background: #ffffff; border-color: var(--edge); color: #4b5563; }
.wait .badge { color: var(--blue); }
/* geprüft, kein Vorteil: tritt zurück */
.none { background: transparent; border-color: #d3d8df; color: #59636e; }
.busy { opacity: .4; cursor: not-allowed; }
.busy.save, .busy.none { opacity: 1; }
.open { box-shadow: 0 0 0 3px rgba(36, 66, 184, .18); }
@media (hover: hover) and (pointer: fine) {
	.chip:not(.busy):hover { border-color: var(--blue); }
	.save:not(.busy):hover { background: var(--blue-strong); border-color: var(--blue-strong); }
	.none:not(.busy):hover { border-color: #9aa3ad; color: #2f3740; }
}
@keyframes turn { to { transform: rotate(360deg); } }
@keyframes land { from { transform: scale(.94); } }
@media (prefers-reduced-motion: reduce) {
	.chip, .meter i { transition: none; }
	.running .badge, .celebrate { animation: none; }
}
`;

	const CHIP_HINTS = {
		idle: "Sucht den günstigsten Preis für diese Fahrt mit Teil-Tickets",
		running: "Suche läuft – antippen zeigt den Fortschritt",
		save: "Teil-Tickets sind günstiger – antippen zeigt die Tickets",
		none: "Ein durchgehendes Ticket ist hier am günstigsten",
		hint: "Aus schon geladenen Preisen – antippen prüft die Fahrt vollständig",
		wait: "Kurze Pause, damit bahn.de nicht sperrt – danach geht die Suche von selbst weiter",
	};
	const CHIP_ICON = { idle: ICON.ticket, running: "M12 4a8 8 0 1 1-8 8", save: ICON.check, none: "M7 12h10", hint: ICON.ticket, wait: ICON.clock };

	/** Fund aus dem Zwischenspeicher, solange er frisch ist und die Mindestersparnis erfüllt. */
	const freshPreview = (conn) =>
		Boolean(
			conn.preview &&
				conn.preview.savings !== null &&
				Date.now() - conn.previewAt < CACHE_MS &&
				worthIt(conn.preview)
		);

	/**
	 * Nach einer Suche kennt das Addon oft schon Teilpreise für andere Fahrten der Liste (jede
	 * Antwort enthält alle Züge des Tages). Hier wird nur gerechnet, nichts angefragt. Ein Fund
	 * ist eine Untergrenze: Er ersetzt keine Prüfung und wird nicht als Ergebnis gemerkt.
	 */
	async function previewOthers() {
		const conns = [...document.querySelectorAll(`.${CHIP}`)].map((chip) => chip.splitConn).filter(Boolean);
		for (const conn of conns) {
			if (conn.result || conn.journey.legs.length === 0) continue;
			try {
				const result = await Core.analyze({
					verbindung: conn.raw,
					opts: conn.opts,
					api: { peekDay },
					offline: true,
					maxSplitPoints: QUICK_POINTS,
				});
				conn.preview = result.options[0] ?? null;
				conn.previewAt = Date.now();
			} catch {
				conn.preview = null;
			}
		}
		refreshChips();
	}
	let checkProgress = null; // { done, total } der laufenden Prüfung, für die Linie im Knopf

	/** Der Knopf des Addons in der Zeile dieser Fahrt, falls sie gerade zu sehen ist. */
	const chipOf = (conn) =>
		[...document.querySelectorAll(`.${CHIP}`)].find((chip) => chip.splitConn === conn) ?? null;

	function makeChip(conn) {
		const chip = document.createElement("span");
		chip.className = CHIP;
		const badge = el("span", { class: "badge" });
		const label = el("span", { class: "label" });
		const meterFill = el("i");
		const meter = el("span", { class: "meter", hidden: "" }, meterFill);
		const button = el("button", { class: "chip", type: "button" }, [badge, label, meter]);
		button.addEventListener("animationend", (event) => {
			if (event.animationName === "land") button.classList.remove("celebrate");
		});
		chip.attachShadow({ mode: "open" }).append(el("style", { text: CHIP_STYLES }), button);
		chip.splitConn = conn;
		chip.splitButton = button;
		chip.splitParts = { badge, label, meter, meterFill, state: "" };
		button.addEventListener("click", (event) => {
			event.preventDefault();
			checkConnection(conn, "page");
		});
		// Klicks auf den Knopf gehören dem Addon, nicht der Zeile von bahn.de.
		for (const type of ["click", "pointerdown", "mousedown", "pointerup", "mouseup", "keydown"]) {
			chip.addEventListener(type, (event) => event.stopPropagation());
		}
		return chip;
	}

	/** Breite Ansicht: oben in der Preisspalte. Schmal liegt die Preisspalte quer: dann links darin. */
	function placeChip(chip, item, slot) {
		const narrow = slot.getBoundingClientRect().width > item.getBoundingClientRect().width * 0.8;
		const mode = getComputedStyle(slot).position === "static" ? "flow" : narrow ? "narrow" : "wide";
		if (chip.dataset.mode === mode) return;
		chip.dataset.mode = mode;
		chip.style.cssText =
			"all:initial;z-index:1;" +
			{
				wide: "position:absolute;top:5px;right:38px;max-width:calc(100% - 46px);",
				narrow: "position:absolute;top:50%;left:46px;transform:translateY(-50%);",
				flow: "display:block;margin:6px 0;",
			}[mode];
	}

	function renderChip(chip) {
		const conn = chip.splitConn;
		const running = Boolean(controller) && lastRun?.conn === conn;
		const busy = Boolean(controller || batch) && !running;
		const best = shownOptions(conn.result)[0];
		let state = "idle";
		let text = "Split-Sparpreis";
		const progress = running && checkProgress ? checkProgress.done / (checkProgress.total + 1) : 0;
		if (running) {
			state = "running";
			// Restzeit statt Zähler: Das beantwortet die Frage, die man beim Warten hat.
			const left = etaLabel();
			if (liveBest && liveBest.savings !== null) {
				// Schon ein Fund: der zählt; die Restzeit steht kurz dahinter.
				const short = left === "gleich fertig" ? "gleich fertig" : left.replace("noch ca. ", "noch ");
				text = `Spare ${formatPrice(liveBest.savings)}` + (short ? ` · ${short}` : "");
			} else {
				text = !checkProgress ? "Suche startet …" : left === "gleich fertig" ? "Gleich fertig" : left ? left.replace("noch", "Noch") : "Suche …";
			}
		} else if (best) {
			state = "save";
			text = best.savings !== null ? `Spare ${formatPrice(best.savings)}` : `${best.segments.length} Tickets: ${formatPrice(best.total)}`;
		} else if (conn.result) {
			state = "none";
			// Gefunden, aber unter der eingestellten Mindestersparnis: ehrlich sagen, wie viel.
			const small = Math.max(0, ...conn.result.options.map((option) => option.savings ?? 0));
			text = small > 0 ? `Spart nur ${formatPrice(small)}` : "Kein Split-Vorteil";
		} else if (resume?.conn === conn) {
			// Angehalten, geht aber von selbst weiter: mit Uhrzeit und dem, was schon gefunden ist.
			state = "wait";
			// Kurz halten: Die Uhrzeit ist das, was man wissen will. Ein Zwischenfund steht im Fenster.
			text = `Weiter um ${clock(resumeTime())}`;
		} else if (freshPreview(conn)) {
			// Noch nicht geprüft, aber aus schon geladenen Preisen steht fest: mindestens so viel.
			state = "hint";
			text = `Spare mind. ${formatPrice(conn.preview.savings)}`;
		}
		const open = !pop.hidden && popAnchor === chip;
		const key = [state, text, busy, open].join("|");
		if (chip.splitKey === key) return;
		chip.splitKey = key;

		const button = chip.splitButton;
		const parts = chip.splitParts;
		const celebrate = parts.state === "running" && state === "save" && !reducedMotion.matches;
		if (parts.state !== state) {
			parts.badge.replaceChildren(icon(CHIP_ICON[state], 14));
			parts.meter.hidden = state !== "running";
			if (state !== "running") parts.meterFill.style.transform = "scaleX(0)";
			parts.state = state;
		}
		if (state === "running") {
			// Erst im nächsten Bild setzen, damit die Linie sichtbar weiterwächst.
			requestAnimationFrame(() => (parts.meterFill.style.transform = `scaleX(${progress})`));
		}
		parts.label.textContent = text;
		button.className =
			`chip ${state}${busy ? " busy" : ""}${open ? " open" : ""}` +
			(celebrate || button.classList.contains("celebrate") ? " celebrate" : "");
		const hint = busy ? "Verfügbar, sobald die laufende Suche fertig ist" : CHIP_HINTS[state];
		button.title = `Gleisfuchs-Addon (nicht von der Deutschen Bahn): ${hint}`;
		button.setAttribute("aria-label", `Gleisfuchs-Addon: ${text}. ${hint}`);
		button.setAttribute("aria-expanded", String(open));
		button.setAttribute("aria-disabled", String(busy));
	}

	function refreshChips() {
		for (const chip of document.querySelectorAll(`.${CHIP}`)) renderChip(chip);
	}

	/** Reisetage, die für die Liste infrage kommen: der gesuchte, nach Mitternacht der nächste. */
	function searchDays() {
		const day = search.when.slice(0, 10);
		const shift = (days) => {
			const date = new Date(`${day}T12:00:00Z`);
			date.setUTCDate(date.getUTCDate() + days);
			return date.toISOString().slice(0, 10);
		};
		return [day, shift(1), shift(-1)];
	}

	/** Abfahrt, Ankunft und Züge einer Zeile, so wie bahn.de sie anzeigt. */
	function rowInfo(item) {
		const times = [...item.querySelectorAll(ROW_TIME)].slice(0, 2).map((node) => node.textContent.trim());
		if (times.length < 2 || !times.every((time) => /^\d\d:\d\d$/.test(time))) return null;
		const trains = [...item.querySelectorAll(ROW_TRAIN)].map((node) => node.textContent.trim());
		return { key: times.join("-"), trains: trains.filter(Boolean) };
	}

	let rowsReady = false; // erst wenn Einstellungen und gemerkte Ergebnisse da sind

	// Angebotsauswahl ("Angebot wählen"): Dort steht nur eine Fahrt, ohne Liste. Der Knopf kommt
	// neben die Überschrift – mit dem schon gefundenen Ergebnis oder zum Prüfen auf Tippen.
	const OFFER_PATH = "/buchung/fahrplan/angebotsauswahl";
	const OFFER_HEAD = ".angebote-page-headline";
	const MONTHS = ["jan", "feb", "mär", "apr", "mai", "jun", "jul", "aug", "sep", "okt", "nov", "dez"];

	/** "Einfache Fahrt: Di. 15. Dez. 2026, 08:36 – 12:37" → { key, days } oder null. */
	function offerInfo(text) {
		const match = /Einfache Fahrt:\s*\S+\s+(\d{1,2})\.\s*([A-Za-zÄäÖöÜü]+)\.?\s+(\d{4}),\s*(\d\d:\d\d)\s*[–-]\s*(\d\d:\d\d)/.exec(text);
		if (!match) return null;
		const month = MONTHS.findIndex((name) => match[2].toLowerCase().startsWith(name));
		if (month < 0) return null;
		const day = `${match[3]}-${String(month + 1).padStart(2, "0")}-${match[1].padStart(2, "0")}`;
		return { key: `${match[4]}-${match[5]}`, days: [day] };
	}

	function decorateOffer() {
		const head = location.pathname.startsWith(OFFER_PATH) ? document.querySelector(OFFER_HEAD) : null;
		let chip = head?.querySelector(`.${CHIP}`) ?? null;
		const info = head && offerInfo(head.innerText);
		// Ohne eindeutig erkannte Fahrt (etwa nach Neuladen dieser Seite) lieber kein Knopf.
		const raw = info && Core.findListTrip(pageTrips, info);
		const conn = raw ? connFor(raw, readOptions()) : null;
		if (!conn || conn.journey.legs.length === 0) {
			chip?.remove();
			return;
		}
		if (chip?.splitConn !== conn) {
			chip?.remove();
			chip = makeChip(conn);
			chip.style.cssText = "all:initial;display:block;margin:10px 0 0;";
			head.append(chip);
		}
		renderChip(chip);
	}

	function decorateRows() {
		if (rowsReady) decorateOffer();
		if (!rowsReady || !search) return;
		const opts = readOptions();
		const days = searchDays();
		for (const item of document.querySelectorAll(ROW)) {
			const slot = item.querySelector(ROW_SLOT);
			const info = slot && rowInfo(item);
			const raw = info && Core.findListTrip(pageTrips, { ...info, days });
			const conn = raw ? connFor(raw, opts) : null;
			let chip = item.querySelector(`.${CHIP}`);
			// Ohne eindeutige Fahrt lieber kein Knopf. Fahrten ohne Gesamtpreis bei bahn.de bekommen
			// trotzdem einen: Zwei Teil-Tickets lassen sich oft auch dann noch kaufen.
			if (!conn || conn.journey.legs.length === 0) {
				chip?.remove();
				continue;
			}
			if (chip?.splitConn !== conn) {
				chip?.remove();
				chip = makeChip(conn);
			}
			if (chip.parentNode !== slot) slot.prepend(chip);
			placeChip(chip, item, slot);
			renderChip(chip);
		}
		positionPop();
	}

	let rowsQueued = false;
	function scheduleRows() {
		if (rowsQueued) return;
		rowsQueued = true;
		requestAnimationFrame(() => {
			rowsQueued = false;
			decorateRows();
		});
	}
	// bahn.de baut die Liste ohne Neuladen um (Tag, "Später", Filter): dann neu zuordnen.
	new MutationObserver(scheduleRows).observe(document.documentElement, { childList: true, subtree: true });
	addEventListener("resize", () => {
		for (const chip of document.querySelectorAll(`.${CHIP}`)) delete chip.dataset.mode;
		scheduleRows();
	});

	/** Prüft, ob in der Adresse eine (neue) Suche steht. bahn.de wechselt Seiten ohne Neuladen. */
	function detect() {
		const next = Core.parseSearchFromUrl(location.href);
		const key = next ? JSON.stringify(next) : "";
		if (key === searchKey) return;
		searchKey = key;
		search = next;

		if (search) {
			bahnCard.value = String(search.opts.bahnCard ?? "none");
			travelClass.value = String(search.opts.travelClass);
			ticketCheck.checked = search.opts.deutschlandTicket;
		}
		updateSummary();
		// Mit erkannter Suche stimmen die Einstellungen meist schon: einklappen.
		setSettingsOpen(false);
		showSearch();
		scheduleRows();
		if (panel.classList.contains("open")) loadConnections();
	}

	function setConnState(conn, running = false) {
		refreshChips();
		if (!conn.state) return; // Fahrt steht nur in der bahn.de-Liste, nicht im Panel
		const best = shownOptions(conn.result)[0];
		let text = "";
		let muted = false;
		if (running) text = "Suche …";
		else if (best && best.savings !== null) text = `Spare ${formatPrice(best.savings)}`;
		else if (best) text = "Split möglich";
		else if (conn.result) {
			text = "Kein Split-Vorteil";
			muted = true;
		}
		conn.state.className = `conn-state num${muted ? " none" : ""}`;
		conn.state.textContent = text;

		// Lohnt sich die Teilung, steht der neue Preis vorn und der alte durchgestrichen daneben.
		const original = conn.journey.price;
		const cheaper = best && best.savings !== null;
		conn.priceNode.classList.toggle("now", Boolean(cheaper));
		if (cheaper) {
			conn.priceNode.replaceChildren(
				el("s", { class: "old", text: formatPrice(original) }),
				formatPrice(best.total)
			);
		} else {
			conn.priceNode.textContent = original === null ? "kein Preis" : formatPrice(original);
		}
	}

	const durationMinutes = (journey) =>
		Math.round(
			(Date.parse(journey.legs.at(-1).arrival) - Date.parse(journey.legs[0].departure)) / 60000
		);
	const formatDuration = (minutes) =>
		`${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")} h`;
	/** Mehr-Fahrzeit gegenüber der schnellsten Fahrt des Tages. */
	const formatExtra = (minutes) => (minutes < 60 ? `+${minutes} Min` : `+${formatDuration(minutes)}`);

	function connRow(conn) {
		const { legs } = conn.journey;
		const minutes = durationMinutes(conn.journey);
		const extra = minutes - fastestMinutes;
		const transfers = legs.length - 1;

		conn.state = el("span");
		conn.priceNode = el("span", { class: "price num" });
		conn.row = el(
			"button",
			{
				class: "conn",
				type: "button",
				// Die Züge stehen in der Aufteilung; hier genügen sie als Tooltip.
				title: `${Number.isFinite(minutes) ? `${formatDuration(minutes)} · ` : ""}${trainNames(conn.journey)}`,
				onclick: () => checkConnection(conn),
			},
			[
				el("span", { class: "title num", text: journeyTimes(conn.journey) }),
				el("span", { class: "meta num" }, [
					// Normalfall ohne Zusatz; gezeigt wird nur, was die Fahrt schlechter macht.
					extra > 0 && el("b", { class: "extra", text: formatExtra(extra) }),
					extra > 0 && transfers > 0 && " · ",
					transfers > 0 && `${transfers}× umsteigen`,
				]),
				el("span", { class: "conn-right" }, [conn.priceNode, conn.state]),
				el("span", { class: "go" }, icon(ICON.chevron, 18)),
			]
		);
		setConnState(conn);
		return conn.row;
	}

	/** Die Verbindungen, die gerade in der Liste stehen (gewähltes Zeitfenster). */
	function visibleConns() {
		return slots.length ? connections.filter((conn) => conn.slot === activeSlot) : connections;
	}

	const slotLabel = (slot) =>
		`${slot.from ? slot.from.slice(11, 13) : "00"}–${slot.to ? slot.to.slice(11, 13) : "24"} Uhr`;

	/** Auswahl der Tageszeit mit dem jeweils günstigsten Preis. */
	function renderDay() {
		const usable = slots
			.map((slot, index) => ({ slot, index }))
			.filter(({ slot }) => slot.best !== null);
		dayBox.hidden = usable.length < 2;
		if (dayBox.hidden) return;

		const min = Math.min(...usable.map(({ slot }) => slot.best));
		cheapestSlot = slots.findIndex((slot) => slot.best === min);
		daySelect.replaceChildren(
			...usable.map(({ slot, index }) =>
				el("option", {
					value: String(index),
					text:
						`${slotLabel(slot)} · ab ${formatPrice(slot.best)}` +
						(index === cheapestSlot ? " · am günstigsten" : ""),
				})
			)
		);
		cheapestLink.textContent = `Günstigste Zeit zeigen (ab ${formatPrice(min)})`;
	}

	/** Zeigt die Verbindungen des gewählten Zeitfensters. */
	function showSlot() {
		// Steht ein Ergebnis gerade neben einer Fahrt auf bahn.de, bleibt es dort.
		if (detailHome === "panel") {
			placeDetail(null);
			results.replaceChildren();
		}
		markActive(null);
		daySelect.value = String(activeSlot);
		// Der Hinweis auf die günstigste Zeit ist nur nötig, solange man woanders ist.
		cheapestLink.hidden = cheapestSlot === activeSlot;
		connList.replaceChildren(
			...visibleConns().map((conn, index) => {
				conn.row.classList.add("enter");
				conn.row.style.setProperty("--delay", `${Math.min(index, 6) * 45}ms`);
				return conn.row;
			})
		);
		updateAllButton();
	}

	async function loadConnections() {
		if (!search || controller) return;
		const opts = readOptions();
		const key = searchKey + JSON.stringify(opts);
		if (key === loadedKey) return;

		loadedKey = key;
		const token = ++listToken;
		connections = [];
		slots = [];
		dayBox.hidden = true;
		updateAllButton();
		if (detailHome === "panel") {
			placeDetail(null);
			results.replaceChildren();
		}
		connList.replaceChildren(loader("Lade die Verbindungen von bahn.de …"));

		try {
			const body = Core.buildListBody(search, opts);
			let slotData = [];
			let rawList = [];
			try {
				// Eine einzige Anfrage liefert die günstigsten Fahrten des ganzen Tages.
				slotData = await api.daySlots(body);
				rawList = slotData.flatMap((slot, index) =>
					slot.verbindungen.map((raw) => ({ raw, slot: index }))
				);
			} catch (error) {
				// Blockt bahn.de gerade, reicht notfalls die Liste, die die Seite schon hat.
				if (error?.guard && !(await api.pageList(body))) throw error;
			}
			if (rawList.length === 0) {
				// Ersatz, falls die Tagesübersicht nichts liefert: die normale Ergebnisliste.
				slotData = [];
				const response = await api.list(body);
				rawList = (response?.verbindungen ?? []).map((raw) => ({ raw, slot: 0 }));
			}
			await checkedReady;
			if (token !== listToken) return;

			connections = rawList
				// Vorhin schon geprüft? Dann steht die Ersparnis gleich in der Zeile.
				.map(({ raw, slot }) => connFor(raw, opts, slot))
				.filter((conn, index, all) => all.indexOf(conn) === index)
				// Ohne Preis lässt sich nichts vergleichen: solche Fahrten bleiben weg.
				.filter((conn) => conn.journey.legs.length > 0 && conn.journey.price !== null)
				.sort(
					(a, b) =>
						Date.parse(a.journey.legs[0].departure) - Date.parse(b.journey.legs[0].departure)
				);
			// Bezugspunkt für die Mehr-Fahrzeit: die schnellste Fahrt des Tages.
			fastestMinutes = Math.min(
				...connections.map((conn) => durationMinutes(conn.journey)).filter(Number.isFinite)
			);
			connections.forEach(connRow);

			if (connections.length === 0) {
				slots = [];
				dayBox.hidden = true;
				connList.replaceChildren(
					note("warn", "bahn.de hat für diese Suche keine Fahrten mit Preis geliefert.")
				);
				return;
			}

			slots = slotData.map((slot, index) => {
				const prices = connections
					.filter((conn) => conn.slot === index && conn.journey.price !== null)
					.map((conn) => conn.journey.price);
				return { from: slot.from, to: slot.to, best: prices.length ? Math.min(...prices) : null };
			});
			homeSlot = Math.max(
				0,
				slots.findIndex(
					(slot) =>
						(!slot.from || search.when >= slot.from) && (!slot.to || search.when < slot.to)
				)
			);
			// Hat die gesuchte Tageszeit keine Fahrt mit Preis, die erste mit Preis zeigen.
			if (slots.length && slots[homeSlot]?.best === null) {
				homeSlot = Math.max(0, slots.findIndex((slot) => slot.best !== null));
			}
			activeSlot = homeSlot;
			renderDay();
			showSlot();
		} catch (error) {
			if (token !== listToken) return;
			loadedKey = "";
			connList.replaceChildren(
				error?.guard
					? problem(error)
					: alertBox(
							"warning",
							"Fahrten konnten nicht geladen werden",
							`${error?.message ?? "Unbekannter Fehler."} Lade die Seite neu und versuche es noch einmal.`
						),
				el("button", {
					class: "text-btn",
					type: "button",
					text: "Erneut versuchen",
					onclick: loadConnections,
				})
			);
		}
	}

	function markActive(active) {
		connections.forEach((conn) => conn.row.classList.toggle("active", conn === active));
	}

	/**
	 * Lohnt sich diese Aufteilung nach der eingestellten Mindestersparnis? Ohne Gesamtpreis
	 * bei bahn.de lässt sich nichts vergleichen: dann immer zeigen.
	 */
	function worthIt(option) {
		if (option.savings === null) return true;
		const setting = minSaving.value;
		if (setting.endsWith("%")) {
			const original = option.total + option.savings;
			return original > 0 && (option.savings / original) * 100 >= parseFloat(setting) - 1e-9;
		}
		return option.savings >= Number(setting) - 0.005;
	}
	/** Die Aufteilungen eines Ergebnisses, die nach der Mindestersparnis gezeigt werden. */
	const shownOptions = (result) => (result?.options ?? []).filter(worthIt);

	// Teilungsbahnhöfe einer gefundenen Lösung. Ältere gemerkte Ergebnisse kennen nur einen.
	const splitStations = (option) => option.stations ?? [option.station];
	/** "Leipzig Hbf", "Leipzig Hbf und Nürnberg Hbf", "A, B und C" */
	function stationList(option) {
		const names = splitStations(option).map((station) => station.name);
		return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} und ${names.at(-1)}`;
	}
	const NUMBER_WORDS = ["", "ein", "zwei", "drei", "vier", "fünf", "sechs"];
	const countWord = (count) => NUMBER_WORDS[count] ?? String(count);
	const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

	/** Ab zwei geprüften Verbindungen: welche Fahrt ist insgesamt am günstigsten? */
	function updateBestBanner() {
		const checked = connections
			.filter((conn) => conn.result)
			.map((conn) => {
				const split = shownOptions(conn.result)[0];
				return { conn, split, price: split?.total ?? conn.result.originalPrice.amount };
			})
			.filter((entry) => entry.price !== null);

		bestBanner.hidden = checked.length < 2;
		if (checked.length < 2) return;

		const cheapest = checked.reduce((a, b) => (b.price < a.price ? b : a));
		bestBanner.textContent =
			`Am günstigsten: ${journeyTimes(cheapest.conn.journey)} Uhr für ${formatPrice(cheapest.price)} – ` +
			(cheapest.split
				? `mit Teilung in ${stationList(cheapest.split)}.`
				: "als durchgehendes Ticket.");
	}

	/** Zeigt den Knopf "Alle prüfen" mit einer ehrlichen Zeitschätzung. */
	function updateAllButton() {
		updateBestBanner();
		const visible = visibleConns();
		const open = visible.filter((conn) => !conn.result).length;
		allButton.hidden = visible.length < 2 || (open === 0 && !batch);
		allButton.disabled = batch;
		if (batch) {
			allButton.textContent = `Prüfe alle Verbindungen … noch ${open}`;
			return;
		}
		allButton.textContent =
			open === visible.length ? "Alle prüfen" : "Übrige prüfen";
	}

	/** Prüft alle Verbindungen der Liste nacheinander und zeigt am Ende die beste. */
	async function checkAll() {
		if (controller || batch) return;
		batch = true;
		detailHome = "panel";
		updateAllButton();

		try {
			// Zuerst die Fahrten, für die aus schon geladenen Preisen eine Ersparnis feststeht –
			// die größte zuerst. Sie teilen sich Teilstrecken mit schon Geprüftem und kosten daher
			// am wenigsten Anfragen. Bei einer Pause ist so das Wichtigste schon da.
			const gain = (conn) => (freshPreview(conn) ? conn.preview.savings : 0);
			const queue = visibleConns()
				.map((conn, index) => ({ conn, index, gain: gain(conn) }))
				.sort((a, b) => b.gain - a.gain || a.index - b.index)
				.map((entry) => entry.conn);
			for (const conn of queue) {
				if (conn.result) continue;
				if (!connections.includes(conn)) return; // die Liste wurde inzwischen neu geladen
				// "Alle prüfen" macht im Hintergrund-Tab Pause und geht weiter, wenn man zurückkommt.
				while (document.hidden) await sleep(1000);
				if (!connections.includes(conn)) return;
				markActive(conn);
				const finished = await start({ verbindung: conn.raw }, conn.opts, conn);
				// Abbruch oder Ablehnung durch bahn.de: nicht mit der nächsten weitermachen.
				// Ist eine Pause der Grund, geht "Alle prüfen" danach von selbst weiter.
				if (!finished) {
					if (resume?.conn === conn) resume.batch = true;
					return;
				}
				updateAllButton();
			}

			const saving = (conn) => shownOptions(conn.result)[0]?.savings ?? null;
			const best = visibleConns()
				.filter((conn) => saving(conn) !== null)
				.sort((a, b) => saving(b) - saving(a))[0];
			if (best) {
				markActive(best);
				placeDetail(best);
				lastRun = { source: { verbindung: best.raw }, opts: best.opts, conn: best };
				renderResult(best.result, best.opts);
			}
		} finally {
			batch = false;
			refreshChips();
			updateAllButton();
		}
	}

	/** home: "panel" (Zeile im Panel angetippt) oder "page" (Knopf in der bahn.de-Liste). */
	function checkConnection(conn, home = "panel") {
		if (batch) return;
		const own = inlineConn === conn && detailHome === home;
		const running = Boolean(controller);
		// Dieselbe Fahrt noch einmal angetippt: zuklappen – auch während der Prüfung
		// (die läuft im Hintergrund weiter, die Ersparnis erscheint dann in der Zeile).
		if (own && !detail.hidden && (running || results.childElementCount > 0)) {
			setDetailOpen(false);
			return;
		}
		// Zugeklappt, aber Prüfung läuft oder Ergebnis liegt vor: einfach wieder aufklappen.
		if (own && detail.hidden && (running || conn.result)) {
			placeDetail(conn);
			return;
		}
		if (running) {
			// Genau diese Fahrt wird schon geprüft (von der anderen Stelle aus): Fortschritt hierher holen.
			if (lastRun?.conn === conn) {
				detailHome = home;
				placeDetail(conn);
			}
			return; // Sonst wird gerade eine andere Fahrt geprüft.
		}
		detailHome = home;
		// Schon geprüft: Ergebnis sofort zeigen, ohne bahn.de erneut zu fragen.
		if (conn.result) {
			markActive(conn);
			placeDetail(conn);
			lastRun = { source: { verbindung: conn.raw }, opts: conn.opts, conn };
			renderResult(conn.result, conn.opts);
			return;
		}
		markActive(conn);
		start({ verbindung: conn.raw }, conn.opts, conn);
	}

	const settingsReady = chrome.storage.local.get("settings").then(({ settings }) => {
		const saved = { ...DEFAULT_SETTINGS, ...settings };
		bahnCard.value = saved.bahnCard;
		travelClass.value = saved.travelClass;
		ageInput.value = saved.age;
		ticketCheck.checked = saved.deutschlandTicket;
		delayCheck.checked = saved.showDelays;
		protectCheck.checked = saved.protect;
		updateCheck.checked = saved.updateCheck;
		minSaving.value = saved.minSaving;
		requestGap.value = saved.requestGap;
		stopGain.value = saved.stopGain;
		applyProtect();
		applyGap();
		learnReady.then(showTally);
		// Die Angaben aus der aktuellen Suche haben Vorrang vor den gespeicherten.
		searchKey = "";
		detect();
		updateSummary();
	});
	// Knöpfe an den Fahrten erst, wenn klar ist, was schon geprüft wurde und was die Seite zeigt.
	Promise.all([settingsReady, checkedReady, pageReplayed]).then(() => {
		rowsReady = true;
		scheduleRows();
	});

	// ---------------------------------------------------------------- Anzeige

	/** Hängt Elemente gestaffelt eingeblendet an die Ergebnisliste. */
	function reveal(nodes) {
		[].concat(nodes).filter(Boolean).forEach((node, index) => {
			node.classList.add("enter");
			node.style.setProperty("--delay", `${Math.min(index, 6) * 55}ms`);
			results.append(node);
		});
	}

	const note = (kind, text) => el("div", { class: `note ${kind}`, text });

	/** Gestaltete Meldung: Symbol, Überschrift, ein Satz, bei Bedarf ein Knopf. */
	function alertBox(iconName, title, text, action) {
		return el("div", { class: "alert", role: "alert" }, [
			el("span", { class: "alert-icon" }, icon(ICON[iconName], 18)),
			el("div", { class: "alert-body" }, [el("strong", { text: title }), el("span", { text }), action]),
		]);
	}

	/** Macht aus einem Fehler die passende Meldung. */
	/** Angehalten, geht aber von selbst weiter: sagen, wann – und dass niemand etwas tun muss. */
	function waitBox(guard, at) {
		const cancel = el("button", {
			class: "link-btn",
			type: "button",
			text: "Nicht automatisch weitermachen",
			onclick: () => {
				cancelResume();
				head.textContent = "Angehalten";
				text.textContent = "Gut, die Suche bleibt angehalten. Ein Klick auf den Knopf an der Fahrt startet sie neu.";
				cancel.remove();
			},
		});
		const reason =
			guard?.kind === "limit"
				? "Gleisfuchs hält sich an seine Obergrenze, damit bahn.de nicht sperrt."
				: guard?.kind === "paused"
					? "Gerade läuft eine Pause, damit bahn.de nicht sperrt."
					: guard?.kind === "unavailable"
						? "bahn.de antwortet gerade nicht richtig."
						: "bahn.de möchte gerade eine Pause.";
		const head = el("strong", { text: "Kurze Pause" });
		const text = el("span", {
			text: `${reason} Um ${clock(at)} Uhr geht es von selbst weiter – du musst nichts tun.`,
		});
		return el("div", { class: "alert wait-box", role: "status" }, [
			el("span", { class: "alert-icon" }, icon(ICON.clock, 18)),
			el("div", { class: "alert-body" }, [head, text, cancel]),
		]);
	}

	function problem(error) {
		const guard = guardOf(error);
		if (!guard) {
			return alertBox("warning", "Das hat nicht geklappt", error?.message || "Unbekannter Fehler.");
		}
		if (guard.kind !== "blocked-off") return alertBox("clock", guard.title, guard.detail);

		// Schutzpause ist aus: direkt anbieten, sie wieder einzuschalten.
		const button = el("button", {
			class: "alert-action",
			type: "button",
			text: "Schutzpause einschalten",
			onclick: () => {
				protectCheck.checked = true;
				saveSettings();
				// bahn.de lehnt gerade ab: die Pause beginnt sofort mit der kürzesten Stufe.
				pause.until = Date.now() + PAUSE_STEPS_MIN[0] * 60_000;
				pause.level = 1;
				savePause();
				tick();
				// Die Leiste oben zeigt jetzt die Pause an, die Meldung hat sich erledigt.
				box.remove();
			},
		});
		const box = alertBox("warning", guard.title, guard.detail, button);
		return box;
	}

	/** Ladeanzeige: der Zug fährt, die Schwellen ziehen vorbei. */
	const loader = (text) =>
		el("div", { class: "loader", role: "status" }, [
			el("div", { class: "scene" }, [
				el("div", { class: "wind" }, [el("i"), el("i"), el("i")]),
				el("div", { class: "train" }, trainDrawing()),
				el("div", { class: "ties" }),
			]),
			el("span", { text }),
		]);

	function journeyLine(journey) {
		const first = journey.legs[0];
		const last = journey.legs.at(-1);
		return `${first.from.name} → ${last.to.name}`;
	}

	const journeyTimes = (journey) =>
		`${formatTime(journey.legs[0].departure)}–${formatTime(journey.legs.at(-1).arrival)}`;
	const trainNames = (journey) => journey.legs.map((leg) => leg.name).join(", ");

	function priceLabel(price) {
		if (price.coveredByDeutschlandTicket) return "D-Ticket";
		return price.amount === null ? "Preis unbekannt" : formatPrice(price.amount);
	}

	function originalCard(original, originalPrice) {
		return el("div", { class: "card plain" }, [
			el("div", { class: "row" }, [
				el("span", { class: "title", text: journeyLine(original) }),
				el("span", { class: "price num", text: priceLabel(originalPrice) }),
			]),
			el("div", {
				class: "sub",
				text: `${formatDate(original.legs[0].departure)} · ${journeyTimes(original)} · ${trainNames(original)}`,
			}),
		]);
	}

	/** Nur wenn etwas offen oder schiefgegangen ist – sonst bleibt die Zeile weg. */
	function statsLine(stats) {
		const parts = [
			stats.notFound && `${stats.notFound} ${stats.notFound === 1 ? "Bahnhof" : "Bahnhöfe"} ohne passende Teilverbindung`,
			stats.noPrice && `${stats.noPrice} ohne Preis`,
			stats.failed && `${stats.failed} mit Fehler`,
			stats.skipped && `${stats.skipped} noch nicht geprüft`,
			stats.reused && `${stats.reused} ${stats.reused === 1 ? "Preis" : "Preise"} schon bekannt, ohne Anfrage`,
			stats.spared && `${stats.spared} ${stats.spared === 1 ? "Anfrage" : "Anfragen"} gespart`,
		].filter(Boolean);
		return parts.length ? el("p", { class: "foot", text: `${parts.join(" · ")}.` }) : null;
	}

	const TICKET_URL = "https://www.bahn.de/buchung/start?vbid=";

	/** Link zu genau dieser Fahrt auf bahn.de (über "Teilen"), sonst zur passenden Suche. */
	async function ticketUrl(journey, opts) {
		try {
			const body = Core.buildShareBody(journey);
			if (body) {
				journey.vbid ??= (await api.share(body))?.vbid;
				if (typeof journey.vbid === "string" && journey.vbid) {
					return TICKET_URL + encodeURIComponent(journey.vbid);
				}
			}
		} catch {
			// Dann führt der Ersatz-Link zur Suche dieser Fahrt.
		}
		return Core.bookingUrl(journey, opts);
	}

	/** Öffnet genau diese Fahrt auf bahn.de in einem neuen Tab. */
	async function openTicket(journey, opts) {
		// Der Tab muss sofort beim Klick aufgehen, sonst blockiert Chrome ihn als Pop-up.
		const tab = window.open("about:blank", "_blank");
		const url = await ticketUrl(journey, opts);
		if (tab) tab.location.replace(url);
		else window.open(url, "_blank");
	}

	/**
	 * Öffnet mehrere Fahrten in eigenen Tabs direkt neben diesem. Die Tabs legt der
	 * Hintergrunddienst an: Zwei Pop-ups aus einem Klick würde Chrome sonst blockieren.
	 */
	async function openTickets(journeys, opts) {
		const urls = [];
		for (const journey of journeys) urls.push(await ticketUrl(journey, opts));
		try {
			const answer = await chrome.runtime.sendMessage({ type: "split-ticket:open-tabs", urls });
			if (answer?.ok) return;
		} catch {
			// Ohne Hintergrunddienst (z. B. nach einem Addon-Update) unten der Ersatzweg.
		}
		for (const url of urls) window.open(url, "_blank");
	}

	function markOpened(button) {
		if (button?.tagName !== "BUTTON") return;
		button.classList.add("done");
		button.querySelector(".buy-done")?.removeAttribute("hidden");
	}

	/**
	 * Wie sicher ist die Aufteilung? Bleibt man an jedem Teilungsbahnhof im selben Zug sitzen,
	 * gibt es kein Anschlussrisiko. Wird an einem Teilungsbahnhof umgestiegen, gelten getrennte
	 * Beförderungsverträge: Wer dort wegen Verspätung den Anschluss verpasst, ist nicht
	 * automatisch abgesichert. Das steht deutlich da, bevor jemand bucht.
	 */
	/** Chance, dass alle Umstiege mit Ticketwechsel klappen, und die Umstiege selbst. */
	const riskOf = (option) => Core.optionRisk(option, globalThis.SplitDelayData);

	/** "in etwa 9 von 10 Fällen" – bewusst grob, es ist eine Schätzung. */
	function oddsText(odds) {
		const tenths = Math.round(odds * 10);
		if (odds >= 0.95) return "fast immer";
		if (tenths <= 0) return "fast nie";
		return `in etwa ${tenths} von 10 Fällen`;
	}

	function riskNote(option) {
		const risk = riskOf(option);
		const changes = risk.changes.map((change) => change.station);
		if (changes.length === 0) {
			return el("div", { class: "risk safe" }, [
				icon(ICON.check, 14),
				el("span", { text: `Kein Anschlussrisiko – du bleibst in ${stationList(option)} sitzen.` }),
			]);
		}
		const names = changes.map((station) => station.name);
		const list = names.length < 2 ? names[0] : `${names.slice(0, -1).join(", ")} und ${names.at(-1)}`;
		const times = risk.changes.map((change) => `${change.minutes} Min`).join(", ");
		// Woher die Zahl kommt, steht im Tooltip – ehrlich als Schätzung.
		const basis = risk.changes
			.map((change) =>
				change.measured
					? `${change.train}: typische Verspätung aus offenen Daten der Deutschen Bahn`
					: `${change.train}: kein eigener Wert, vorsichtiger Durchschnitt`
			)
			.join("; ");
		// Klappt es fast immer, genügt ein ruhiger Hinweis; sonst die deutliche Warnung.
		const calm = risk.odds >= 0.9;
		return el(
			"div",
			{
				class: `risk ${calm ? "ok" : "care"}`,
				title:
					"Jedes Ticket gilt für sich: Verpasst du den Anschluss wegen Verspätung, hast du keinen Anspruch auf den nächsten Zug. " +
					`Schätzung aus Umstiegszeit und typischer Verspätung (${basis}). Keine Vorhersage für deinen Reisetag.`,
			},
			[
				icon(calm ? ICON.clock : ICON.warning, 14),
				el("span", {}, [
					el("b", { text: `Umstieg in ${list} (${times}) klappt ${oddsText(risk.odds)}. ` }),
					"Getrennte Tickets: Bei Verspätung bist du dort nicht abgesichert.",
				]),
			]
		);
	}

	/**
	 * Eine deutlich sicherere Aufteilung, die fast so viel spart wie die gezeigte – oder null.
	 * "Deutlich": die Chance liegt 15 Punkte höher; "fast so viel": mindestens 60 % der Ersparnis.
	 */
	function saferOption(options, option) {
		if (!option || option.savings === null) return null;
		const odds = riskOf(option).odds;
		if (odds >= 0.9) return null;
		return (
			options
				.filter((other) => other !== option && other.savings !== null && other.savings >= option.savings * 0.6)
				.map((other) => ({ other, odds: riskOf(other).odds }))
				.filter((entry) => entry.odds >= odds + 0.15)
				.sort((a, b) => b.odds - a.odds || b.other.savings - a.other.savings)[0] ?? null
		);
	}

	/**
	 * Alle Teil-Tickets als eine ruhige Liste: Nummer, Strecke mit Zeit, Preis. Jede Zeile
	 * öffnet ihr Ticket; der Knopf darunter öffnet alle auf einmal.
	 */
	function ticketList(option, opts) {
		const { segments, prices } = option;
		const rows = segments.map((segment, index) => {
			const first = segment.legs[0];
			const last = segment.legs.at(-1);
			const covered = prices[index].coveredByDeutschlandTicket;
			const body = [
				el("span", { class: `trow-no${index % 2 ? " alt" : ""}`, text: String(index + 1) }),
				el("span", { class: "trow-text" }, [
					el("b", { text: `${first.from.name} → ${last.to.name}` }),
					el("span", { class: "num", text: `${formatTime(first.departure)}–${formatTime(last.arrival)} Uhr` }),
				]),
				el("b", { class: "trow-price num", text: priceLabel(prices[index]) }),
			];
			if (covered) return el("div", { class: "trow covered" }, [...body, el("span", { class: "trow-go" })]);
			const go = el("span", { class: "trow-go" }, [icon(ICON.external, 15)]);
			const row = el(
				"button",
				{
					class: "trow",
					type: "button",
					title: `Ticket ${index + 1} auf bahn.de öffnen`,
					onclick: () => {
						openTicket(segment, opts);
						markRow(row);
					},
				},
				[...body, go]
			);
			return row;
		});
		const buyable = segments.filter((_, index) => !prices[index].coveredByDeutschlandTicket);
		const buttons = rows.filter((row) => row.tagName === "BUTTON");
		return el("div", { class: "tlist" }, [
			el("div", { class: "trows" }, rows),
			buyable.length > 1 && bothButton(buyable, opts, buttons),
			buyable.length === 1 &&
				el("p", { class: "hint-line", text: "Das andere Teilstück gilt mit dem Deutschlandticket." }),
		]);
	}

	function markRow(row) {
		if (row?.tagName !== "BUTTON" || row.classList.contains("done")) return;
		row.classList.add("done");
		row.querySelector(".trow-go")?.replaceChildren(icon(ICON.check, 15));
		row.title = "Geöffnet – noch einmal antippen öffnet es erneut";
	}

	/** Ein Klick, ein Tab je Teil-Ticket: alle zum Kaufen auf bahn.de. */
	function bothButton(journeys, opts, singles) {
		const count = journeys.length;
		const which = count === 2 ? "Beide" : `Alle ${countWord(count)}`;
		const title = el("b", { text: `${which} Tickets öffnen` });
		const sub = el("span", { class: "buy-sub", hidden: "" });
		const button = el(
			"button",
			{
				class: "buy both",
				type: "button",
				onclick: async () => {
					if (button.disabled) return;
					button.disabled = true;
					title.textContent = "Tickets werden geöffnet …";
					try {
						await openTickets(journeys, opts);
						title.textContent = `${which} Tickets geöffnet`;
						sub.textContent = "Jetzt in den neuen Tabs nacheinander kaufen";
						sub.hidden = false;
						button.classList.add("done");
						singles.forEach(markRow);
					} finally {
						button.disabled = false;
					}
				},
			},
			[el("span", { class: "buy-main" }, [title, icon(ICON.external, 16)]), sub]
		);
		return button;
	}

	const verdict = (title, sub, good = false) =>
		el("div", { class: `verdict${good ? " good" : ""}` }, [
			el("strong", { text: title }),
			sub && el("span", { text: sub }),
		]);

	/** Ein Knopf je Ticket: Preis, Strecke und Zeit stehen direkt darauf. */
	function ticketButton(label, journey, price, opts, secondary = false) {
		if (price.coveredByDeutschlandTicket) {
			return el("p", { class: "hint-line", text: `${label}: gilt mit dem Deutschlandticket.` });
		}
		const first = journey.legs[0];
		const last = journey.legs.at(-1);
		const done = el("span", { class: "buy-done", hidden: "" }, [icon(ICON.check, 14), "geöffnet"]);
		const button = el(
			"button",
			{
				class: secondary ? "buy secondary" : "buy",
				type: "button",
				onclick: () => {
					openTicket(journey, opts);
					// Bei zwei Tickets hilft der Haken, den Überblick zu behalten.
					markOpened(button);
				},
			},
			[
				el("span", { class: "buy-main" }, [
					el("b", { text: `${label} buchen` }),
					el("b", { class: "num", text: priceLabel(price) }),
				]),
				el("span", {
					class: "buy-sub num",
					text: `${first.from.name} → ${last.to.name} · ${formatTime(first.departure)}–${formatTime(last.arrival)}`,
				}),
				done,
			]
		);
		return button;
	}

	/** Zählt einen Preis vom alten auf den neuen Betrag herunter – einmal, beim Erscheinen. */
	function countDown(node, from, to) {
		node.textContent = formatPrice(to);
		if (reducedMotion.matches || from === null || from <= to) return;
		const startAt = performance.now();
		const DURATION = 700;
		node.textContent = formatPrice(from);
		const step = (now) => {
			const t = Math.min(1, (now - startAt) / DURATION);
			const eased = 1 - (1 - t) ** 3;
			node.textContent = formatPrice(from + (to - from) * eased);
			if (t < 1 && node.isConnected) requestAnimationFrame(step);
			else node.textContent = formatPrice(to);
		};
		// Erst loslegen, wenn das Ergebnis eingeblendet ist.
		setTimeout(() => requestAnimationFrame(step), 180);
	}

	/**
	 * Gezeichnete Aufteilung: eine Linie von Start bis Ziel, an jedem Teilungsbahnhof ein
	 * Punkt, jedes Ticket ein Abschnitt. Die Längen folgen der Fahrzeit; eine Mindestbreite
	 * hält kurze Abschnitte lesbar.
	 */
	function splitRoute(option) {
		const { segments } = option;
		const count = segments.length;
		const minutes = segments.map((segment) => Math.max(1, durationMinutes(segment)));
		const sum = minutes.reduce((a, b) => a + b, 0);
		const floor = count === 2 ? 0.3 : 0.2;
		const raw = minutes.map((value) => Math.max(floor, value / sum));
		const shares = raw.map((value) => value / raw.reduce((a, b) => a + b, 0));
		let at = 0;
		const marks = splitStations(option).map((station, index) => {
			at += shares[index];
			return el("span", {
				class: "split-mid",
				style: `left:${at * 100}%;max-width:${Math.min(shares[index], shares[index + 1]) * 200 - 4}%`,
				text: station.name,
			});
		});
		const parts = segments.map((_, index) =>
			el(
				"div",
				{
					class:
						"split-seg" +
						(index === 0 ? " start" : "") +
						(index < count - 1 ? " cut" : " end") +
						(index % 2 ? " alt" : ""),
					style: `--delay:${index * 220}ms`,
				},
				[el("i")]
			)
		);
		return el(
			"div",
			{
				class: "split",
				style: `grid-template-columns:${shares.map((share) => `${share}fr`).join(" ")}`,
				"aria-hidden": "true",
			},
			[...marks, ...parts]
		);
	}

	/** Das Ergebnis auf einen Blick: neuer Preis, alter Preis, Ersparnis, Aufteilung. */
	function savingsHero(option, originalPrice, where) {
		const big = el("b", { class: "win-big num" });
		const node = el("div", { class: "win" }, [
			el("span", {
				class: "win-label",
				text: option.savings !== null
					? `Mit ${countWord(option.segments.length)} Tickets`
					: `${capitalize(countWord(option.segments.length))} Tickets zusammen`,
			}),
			el("div", { class: "win-row" }, [
				big,
				originalPrice.amount !== null && el("s", { class: "win-old num", text: formatPrice(originalPrice.amount) }),
				option.savings !== null && el("span", { class: "win-badge num", text: `${formatPrice(option.savings)} günstiger` }),
			]),
			splitRoute(option),
			where && el("span", { class: "win-sub", text: where }),
		]);
		countDown(big, originalPrice.amount, option.total);
		return node;
	}

	/** Zeile der bahn.de-Liste zu einer Abfahrt ("10:00-14:30"), falls sie gerade zu sehen ist. */
	function rowFor(key) {
		return [...document.querySelectorAll(ROW)].find((item) => rowInfo(item)?.key === key) ?? null;
	}

	/**
	 * Nur Fahrten, die gerade in der Liste stehen. Der Speicher der mitgelesenen Antworten
	 * kennt auch ältere Suchen (andere Klasse, andere Reisende) – deren Preise gelten hier nicht.
	 */
	function listedTrips() {
		// Außerhalb der Ergebnisliste (etwa auf "Angebot wählen") steht keine Liste da.
		if (!search) return [];
		const days = searchDays();
		return [...document.querySelectorAll(ROW)].flatMap((item) => {
			const info = rowInfo(item);
			const raw = info && Core.findListTrip(pageTrips, { ...info, days });
			return raw ? [{ raw, at: 0 }] : [];
		});
	}

	function showRow(key) {
		const row = rowFor(key);
		if (!row) return;
		if (detailHome === "page") setDetailOpen(false);
		const calm = reducedMotion.matches;
		row.scrollIntoView({ block: "center", behavior: calm ? "auto" : "smooth" });
		// Kurz umranden, damit das Auge die Fahrt nach dem Scrollen sofort findet.
		row.animate(
			[{ boxShadow: "0 0 0 3px #2442b8" }, { boxShadow: "0 0 0 3px #2442b8", offset: 0.6 }, { boxShadow: "0 0 0 3px rgba(36, 66, 184, 0)" }],
			{ duration: calm ? 2400 : 1800, easing: "ease-out" }
		);
	}

	/**
	 * Spartipps, die keine Anfrage kosten: Sie rechnen nur mit dem, was schon da ist.
	 * 1. Andere Abfahrten am selben Tag aus der geladenen Liste, die durchgehend deutlich
	 *    weniger kosten als das Beste für diese Fahrt.
	 * 2. Ohne eingetragene BahnCard: was eine BahnCard 25 auf diese Fahrt etwa bringen würde.
	 */
	/** "Anderer Zug bis Köln Hbf" – was an einer Möglichkeit mit anderen Zügen anders ist. */
	function otherTrainLabel({ part, station }) {
		if (part === "both") return `Andere Züge, Umstieg in ${station.name}`;
		return `Anderer Zug ${part === "first" ? "bis" : "ab"} ${station.name}`;
	}

	/** Die Möglichkeiten, zwischen denen gewählt wird: Aufteilungen und andere Züge. */
	function choicePool(root) {
		return [...shownOptions(root), ...(root.alternatives ?? []).filter(worthIt)];
	}

	/** Zeigt eine Möglichkeit aus choicePool – als Aufteilung oder als Fahrt mit anderen Zügen. */
	function showChoice(root, other, opts) {
		const index = shownOptions(root).indexOf(other);
		if (index >= 0) renderResult(root, opts, index);
		else renderResult({ ...root, options: [other], alternatives: [], base: root }, opts);
	}

	const CHOICE_NAME = { cheapest: "Günstigste", safest: "Sicherste", fastest: "Schnellste" };

	/** "3:45 Std" */
	function durationText(minutes) {
		return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")} Std`;
	}

	/**
	 * Auswahl oben im Ergebnis: günstigste, sicherste, schnellste Möglichkeit. Erscheint nur,
	 * wenn es wirklich etwas abzuwägen gibt (mindestens zwei spürbar verschiedene).
	 */
	function choiceBar(root, option, opts) {
		const choices = Core.pickChoices(choicePool(root), globalThis.SplitDelayData);
		if (choices.length < 2) return null;
		return el(
			"div",
			{ class: "choices", role: "group", "aria-label": "Möglichkeiten im Vergleich" },
			choices.map((choice) => {
				const shown = choice.option === option;
				const risky = riskOf(choice.option).changes.length > 0;
				return el(
					"button",
					{
						class: "choice",
						type: "button",
						"aria-pressed": String(shown),
						title: choice.option.otherTrain
							? `${otherTrainLabel(choice.option.otherTrain)}. Umstieg mit getrennten Tickets.`
							: "Dieselben Züge wie angezeigt.",
						onclick: () => {
							if (!shown) showChoice(root, choice.option, opts);
						},
					},
					[
						el("span", { class: "choice-name", text: CHOICE_NAME[choice.kind] }),
						el("b", { class: "choice-price num", text: formatPrice(choice.option.total) }),
						el("span", {
							class: "choice-sub",
							text: `${durationText(choice.minutes)} · ${risky ? `Anschluss ${oddsText(choice.odds)}` : "kein Anschlussrisiko"}`,
						}),
					]
				);
			})
		);
	}

	// ------------------------------------------------- Ticket über das Ziel hinaus

	let beyondBusy = false;

	/** Fragt auf Wunsch, ob ein Ticket mit demselben Zug über das Ziel hinaus weniger kostet. */
	async function checkBeyond(root, best, opts, button) {
		if (beyondBusy || controller) return;
		beyondBusy = true;
		const label = button.textContent;
		button.disabled = true;
		button.textContent = "Prüfe Tickets über das Ziel hinaus …";
		let failed = null;
		try {
			root.beyond = await Core.analyzeBeyond({ original: root.original, opts, api, best });
		} catch (error) {
			failed = error;
		} finally {
			beyondBusy = false;
		}
		// Nur anzeigen, wenn dieses Ergebnis noch zu sehen ist.
		if (!button.isConnected) return;
		if (!failed) return renderResult(root, opts);
		// Fehlgeschlagen (Pause, Netz): Meldung zeigen, der Link bleibt für einen neuen Versuch.
		button.disabled = false;
		button.textContent = label;
		const box = problem(failed);
		box.classList.add("beyond-error");
		const links = button.closest(".foot-links");
		links?.parentNode.querySelector(".beyond-error")?.remove();
		links?.before(box);
	}

	/** Was die Prüfung über das Ziel hinaus ergeben hat. */
	function beyondBox(beyond, opts) {
		if (beyond.options.length === 0) {
			const text =
				beyond.reason === "ends"
					? "Der Zug endet an deinem Ziel – ein Ticket darüber hinaus gibt es nicht."
					: beyond.reason === "unknown"
						? "Der weitere Laufweg des Zuges ließ sich nicht ermitteln."
						: "Ein Ticket über dein Ziel hinaus ist hier nicht günstiger.";
			return note("info", text);
		}
		return el("div", { class: "tips beyond" }, [
			...beyond.options.map((found) =>
				el("div", { class: "tip" }, [
					icon(ICON.ticket, 16),
					el("span", {}, [
						el("b", { text: `Ticket bis ${found.beyond.name}: ` }),
						`${formatPrice(found.total)} – ${formatPrice(found.savings)} weniger als ${formatPrice(found.total + found.savings)}. Du steigst in ${found.exitAt.name} aus, der Rest der Fahrt verfällt.`,
					]),
					el("button", {
						class: "link-btn",
						type: "button",
						text: "Ticket ansehen",
						onclick: () => openTicket(found.journey, opts),
					}),
				])
			),
			el("span", {
				class: "beyond-note",
				text: "Ein Ticket, kein Anschlussrisiko. Ob früheres Aussteigen bei deinem Ticket erlaubt ist, steht in den Beförderungsbedingungen – das Addon kann das nicht prüfen.",
			}),
		]);
	}

	function savingTips(result, option, opts) {
		const { original, originalPrice } = result;
		const best = option?.total ?? originalPrice.amount;
		if (originalPrice.coveredByDeutschlandTicket || typeof best !== "number") return null;
		const tips = [];

		for (const trip of Core.cheaperDepartures(listedTrips(), original, best)) {
			const [from, to] = trip.key.split("-");
			tips.push(
				el("div", { class: "tip" }, [
					icon(ICON.clock, 16),
					el("span", {}, [
						el("b", { class: "num", text: `${from}–${to} Uhr: ` }),
						`durchgehend ${formatPrice(trip.price)} (${formatPrice(trip.gain)} weniger)`,
					]),
					rowFor(trip.key) &&
						el("button", { class: "link-btn", type: "button", text: "Zur Fahrt", onclick: () => showRow(trip.key) }),
				])
			);
		}

		// Andere Züge auf den Teilstrecken – aus schon geladenen Antworten. Die zwei günstigsten.
		const others = (result.alternatives ?? [])
			.filter((other) => worthIt(other) && other.total <= best - 0.005)
			.slice(0, 2);
		for (const other of others) {
			const { departure, arrival } = other.otherTrain;
			const leaves = formatTime(departure) !== formatTime(original.legs[0].departure);
			const arrives = formatTime(arrival) !== formatTime(original.legs.at(-1).arrival);
			const change =
				[
					leaves && `Abfahrt ${formatTime(departure)} statt ${formatTime(original.legs[0].departure)} Uhr`,
					arrives && `Ankunft ${formatTime(arrival)} statt ${formatTime(original.legs.at(-1).arrival)} Uhr`,
				]
					.filter(Boolean)
					.join(", ") || "Abfahrt und Ankunft wie angezeigt";
			tips.push(
				el("div", { class: "tip" }, [
					icon(ICON.warning, 16),
					el("span", {}, [
						el("b", { text: `${otherTrainLabel(other.otherTrain)}: ` }),
						`${formatPrice(other.total)} (${formatPrice(best - other.total)} weniger). ${change}, Umstieg mit getrennten Tickets.`,
					]),
					el("button", {
						class: "link-btn",
						type: "button",
						text: "Ansehen",
						onclick: () => showChoice(result.base ?? result, other, opts),
					}),
				])
			);
		}

		const withCard = best * 0.25;
		if (opts.bahnCard === null && withCard >= 10) {
			tips.push(
				el("div", { class: "tip" }, [
					icon(ICON.ticket, 16),
					el("span", {}, [
						el("b", { text: "Mit BahnCard 25: " }),
						`rund ${formatPrice(withCard)} weniger. Die Karte kostet extra; hast du eine, gib sie in der Suche an.`,
					]),
				])
			);
		}

		return tips.length ? tips : null;
	}

	/** chosen: welche der gefundenen Teilungen gezeigt wird (0 = die günstigste). */
	function renderResult(result, opts, chosen = 0) {
		const { original, originalPrice, stats, stopped } = result;
		const options = shownOptions(result);
		// Gefunden, aber unter der eingestellten Mindestersparnis: Das sagen wir dazu.
		const belowMin = result.options.length - options.length;
		results.replaceChildren();
		const nodes = [];
		const option = options[chosen] ?? options[0];
		const links = [];

		if (stopped) {
			const cancelled = stopped instanceof Core.CancelledError;
			nodes.push(
				cancelled
					? note("warn", "Suche abgebrochen – das Ergebnis ist unvollständig.")
					: result.resumeAt
						? waitBox(guardOf(stopped), result.resumeAt)
						: problem(stopped)
			);
		}

		// In der Liste steht die Fahrt schon darüber; bei einem eingefügten Link fehlt sie sonst.
		if (!inlineConn) nodes.push(originalCard(original, originalPrice));

		if (originalPrice.coveredByDeutschlandTicket) {
			nodes.push(verdict("Gilt mit dem Deutschlandticket.", "Du brauchst kein weiteres Ticket.", true));
		} else if (!option && belowMin > 0) {
			const small = Math.max(...result.options.map((other) => other.savings ?? 0));
			nodes.push(
				verdict(
					"Lohnt sich nach deiner Einstellung nicht.",
					`Die beste Teilung spart nur ${formatPrice(small)}. Die Mindestersparnis lässt sich in den Einstellungen ändern.`
				),
				ticketButton("Ticket", original, originalPrice, opts)
			);
		} else if (!option) {
			const incomplete = (stats.asked ?? 0) > 0 && (stats.answered ?? 0) < stats.asked / 2;
			// Abgebrochen, abgelehnt oder Obergrenze: kein Urteil über das, was ungeprüft blieb.
			const message = stopped
				? (stats.answered ?? 0) === 0
					? result.resumeAt
						? verdict("Noch nicht geprüft.", "Das Ergebnis erscheint hier, sobald die Pause vorbei ist.")
						: verdict("Noch nicht geprüft.", "Später einfach den Knopf an der Fahrt noch einmal antippen.")
					: verdict(
							"Bisher ist das durchgehende Ticket am günstigsten.",
							"Die Prüfung ist nicht abgeschlossen – weitere Aufteilungen sind noch offen."
						)
				: originalPrice.amount === null
					? verdict("Preis für das durchgehende Ticket unbekannt.", "Prüfe den Preis auf bahn.de.")
				: incomplete
					? verdict(
							"Die Prüfung war nicht vollständig.",
							`Nur für ${stats.answered ?? 0} von ${stats.asked ?? 0} Teilstrecken gab es einen Preis.`
						)
					: stats.multiOpen
						? // Nur zwei Tickets geprüft: Über drei und mehr ist noch nichts gesagt.
							verdict("Mit zwei Tickets wird es nicht günstiger.", "Drei und mehr Tickets lassen sich unten noch prüfen.")
						: verdict("Ein durchgehendes Ticket ist hier am günstigsten.");
			nodes.push(
				message,
				ticketButton("Ticket", original, originalPrice, opts)
			);
		} else {
			const { segments } = option;
			// Dieselben Züge sind der Normalfall und brauchen keinen Satz; ein anderer Zug schon.
			const where = option.otherTrain
				? `${otherTrainLabel(option.otherTrain)}${option.otherTrain.part === "both" ? "." : ", der Rest bleibt wie angezeigt."}`
				: "";
			const bar = stopped ? null : choiceBar(result.base ?? result, option, opts);
			// Steht oben schon die Auswahl mit der sichersten Möglichkeit, braucht es den Hinweis nicht doppelt.
			const safer = bar ? null : saferOption(options, option);
			nodes.push(
				bar,
				savingsHero(option, originalPrice, where),
				riskNote(option),
				safer &&
					el(
						"button",
						{
							class: "safer",
							type: "button",
							onclick: () => renderResult(result, opts, options.indexOf(safer.other)),
						},
						[
							icon(ICON.check, 14),
							el("span", {}, [
								el("b", { text: "Sicherer: " }),
								`Teilung in ${stationList(safer.other)} spart ${formatPrice(safer.other.savings)}` +
									(safer.odds >= 0.999 ? " – ohne Anschlussrisiko." : ` – Anschluss klappt ${oddsText(safer.odds)}.`),
							]),
						]
					),
				ticketList(option, opts)
			);
			links.push(
				el("button", {
					class: "link-btn",
					type: "button",
					text:
						"Durchgehendes Ticket" +
						(originalPrice.amount === null ? "" : ` (${formatPrice(originalPrice.amount)})`),
					onclick: () => openTicket(original, opts),
				})
			);
		}

		if (result.base) {
			links.push(
				el("button", {
					class: "link-btn",
					type: "button",
					text: "Zurück zu denselben Zügen",
					onclick: () => renderResult(result.base, opts),
				})
			);
		}

		// Alles Weitere bleibt eingeklappt, bis jemand danach sucht.
		const more = options
			.map((other, index) =>
				other === option
					? null
					: el("button", {
							class: "link-btn",
							type: "button",
							text:
								`${capitalize(countWord(other.segments.length))} Tickets, Teilung in ${stationList(other)}` +
								(other.savings === null ? "" : ` (spart ${formatPrice(other.savings)})`) +
								(riskOf(other).changes.length ? ` · Anschluss klappt ${oddsText(riskOf(other).odds)}` : " · kein Anschlussrisiko"),
							onclick: () => renderResult(result, opts, index),
						})
			)
			.filter(Boolean);
		if (stats.skipped > 0 && !stopped && lastRun) {
			const { source, opts: runOpts, conn, multi } = lastRun;
			more.push(
				el("button", {
					class: "link-btn",
					type: "button",
					text: "Weitere Teilungsbahnhöfe durchsuchen",
					onclick: () => {
						if (!controller) start(source, runOpts, conn, THOROUGH_POINTS, multi);
					},
				})
			);
		}
		if (more.length) {
			links.push(
				el("details", { class: "more" }, [
					el("summary", { text: "Weitere Möglichkeiten" }),
					el("div", { class: "links" }, more),
				])
			);
		}
		// Drei und mehr Tickets kosten zusätzliche Anfragen: nur auf Wunsch. Was schon geholt ist,
		// bleibt gemerkt – die Prüfung beginnt also nicht von vorn.
		if (stats.multiOpen && !stopped && lastRun) {
			const { source, opts: runOpts, conn, maxSplitPoints } = lastRun;
			links.unshift(
				el("button", {
					class: "link-btn",
					type: "button",
					text: "Auch drei und mehr Tickets prüfen",
					title: "Kostet ein paar weitere Anfragen bei bahn.de",
					onclick: () => {
						if (!controller) start(source, runOpts, conn, maxSplitPoints ?? QUICK_POINTS, true);
					},
				})
			);
		}

		// Ticket über das Ziel hinaus: kostet Anfragen, deshalb nur auf Wunsch.
		const whole = result.base ?? result;
		const bestKnown = shownOptions(whole)[0]?.total ?? originalPrice.amount;
		if (whole.beyond) {
			nodes.push(beyondBox(whole.beyond, opts));
		} else if (
			!stopped &&
			!originalPrice.coveredByDeutschlandTicket &&
			typeof bestKnown === "number" &&
			original.legs.at(-1)?.journeyId
		) {
			const button = el("button", {
				class: "link-btn",
				type: "button",
				text: "Ticket über das Ziel hinaus prüfen",
				title: "Manchmal kostet ein Ticket bis zu einem späteren Halt desselben Zuges weniger. Kostet bis zu fünf weitere Anfragen bei bahn.de.",
				onclick: () => checkBeyond(whole, bestKnown, opts, button),
			});
			links.push(button);
		}

		// Spartipps ohne weitere Anfrage – nur bei einem vollständigen Ergebnis. Eingeklappt,
		// solange es eine Aufteilung gibt; ohne sie sind die Tipps das Interessanteste.
		const tips = stopped ? null : savingTips(result, option, opts);
		if (tips) {
			links.push(
				el("details", { class: "more", ...(!option && { open: "" }) }, [
					el("summary", { text: `Noch mehr sparen (${tips.length})` }),
					el("div", { class: "tips" }, tips),
				])
			);
		}
		if (links.length) nodes.push(el("div", { class: "links foot-links" }, links));

		// Nur Auffälliges melden; "noch nicht geprüft" steckt schon hinter "Mehr".
		if (stats.notFound || stats.noPrice || stats.failed) nodes.push(statsLine({ ...stats, skipped: 0 }));
		reveal(nodes);

		// Zugeklappt (Prüfung lief im Hintergrund): nicht springen, die Zeile zeigt die Ersparnis.
		if (detail.hidden) return;
		if (detail.parentNode === popBody) {
			// Neben der Fahrt: nur so weit scrollen, dass das Ergebnis ganz zu sehen ist.
			if (!pop.hidden) pop.scrollIntoView({ block: "nearest", behavior: reducedMotion.matches ? "auto" : "smooth" });
			return;
		}
		// So scrollen, dass die Fahrt und ihr Ergebnis zusammen zu sehen sind.
		const anchor = inlineConn?.row ?? results;
		const top =
			anchor.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 12;
		body.scrollTo({ top, behavior: reducedMotion.matches ? "auto" : "smooth" });
	}

	// ------------------------------------------------------------- Fortschritt

	const moveTrain = (fraction) => {
		trainLane.style.transform = `translateX(${fraction * 100}%)`;
		routeFill.style.transform = `scaleX(${fraction})`;
	};

	function buildRoute(total) {
		const dot = (fraction, extra = "") =>
			el("i", { class: `dot ${extra}`, style: `left:${fraction * 100}%` });
		dots = Array.from({ length: total }, (_, index) => dot((index + 1) / (total + 1)));
		route.replaceChildren(
			el("div", { class: "rail" }),
			routeFill,
			dot(0, "end"),
			...dots,
			dot(1, "end"),
			trainLane
		);
	}

	function onProgress(progress) {
		if (progress.phase === "original") {
			statusText.textContent = "Lade die Verbindung …";
			statusCount.textContent = "";
			results.replaceChildren(loader("Lade die Verbindung von bahn.de …"));
			return;
		}

		if (progress.phase === "found") {
			if (progress.index !== undefined) dots[progress.index]?.classList.add("hit");
			foundCount++;
			const { option } = progress;
			if (worthIt(option) && (!liveBest || option.total < liveBest.total)) {
				liveBest = option;
				foundText.hidden = false;
				foundText.replaceChildren(
					el("span", { text: "Bisher am günstigsten: " }),
					el("b", { class: "num", text: formatPrice(option.total) }),
					el("span", {
						class: "num",
						text:
							` mit ${countWord(option.segments.length)} Tickets` +
							(option.savings === null ? "" : ` · ${formatPrice(option.savings)} günstiger`),
					})
				);
				refreshChips();
			}
			return;
		}

		if (progress.checked === 0) {
			buildRoute(progress.points);
			trainAt = 0;
			results.replaceChildren();
			if (!inlineConn) {
				reveal([originalCard(progress.original, progress.originalPrice)]);
			}
		}
		estimate(progress.checked, progress.total);
		checkProgress = { done: progress.checked + 1, total: progress.total };
		// Die Punkte der Bahnhöfe, zwischen denen gerade ein Ticket geprüft wird.
		for (const node of progress.edge) dots[node - 1]?.classList.add("done");
		stationText = `Teilstück ${progress.stations.join(" → ")}`;
		statusText.textContent = stationText;
		statusCount.textContent = `Prüfung ${progress.checked + 1} von ${progress.total}`;
		// Die Zahl der Prüfungen kann unterwegs wachsen: Der Zug fährt trotzdem nie rückwärts.
		trainAt = Math.max(trainAt, (progress.checked + 1) / (progress.total + 1));
		moveTrain(trainAt);
		showEta();
	}

	// ------------------------------------------------------------- Restzeit
	// Geschätzt aus der bisher gemessenen Zeit je Bahnhof. Zu Beginn gilt ein Richtwert;
	// je mehr Bahnhöfe geprüft sind, desto mehr zählt die Messung. Bahnhöfe, deren Preise
	// schon vorliegen, gehen schneller – auch das fließt so von selbst ein.
	const eta = { startedAt: 0, endAt: 0 };
	let trainAt = 0; // wie weit der Zug auf der Strecke ist (0 … 1)
	let liveBest = null; // günstigste Aufteilung der laufenden Suche, schon vor dem Ende

	function estimate(checked, total, guess = requestGuessMs()) {
		const now = Date.now();
		if (checked === 0) eta.startedAt = now;
		const perPoint = (now - eta.startedAt + guess) / (checked + 1);
		eta.endAt = now + (total - checked) * perPoint;
	}

	/** "noch ca. 25 Sek." – gerundet, damit die Zahl ruhig herunterzählt statt zu springen. */
	function etaLabel() {
		if (!eta.endAt) return "";
		const seconds = Math.max(0, (eta.endAt - Date.now()) / 1000);
		if (seconds < 8) return "gleich fertig";
		if (seconds < 60) return `noch ca. ${Math.ceil(seconds / 5) * 5} Sek.`;
		const minutes = Math.round(seconds / 60);
		return minutes === 1 ? "noch ca. 1 Min." : `noch ca. ${minutes} Min.`;
	}

	function showEta() {
		etaText.textContent = etaLabel();
		refreshChips();
	}

	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	function setRunning(running) {
		refreshChips();
		connList.classList.toggle("busy", running);
		startButton.disabled = running;
		startSpinner.hidden = !running;
		startLabel.textContent = running ? "Suche läuft …" : "Split-Sparpreis suchen";
		statusBox.hidden = !running;
	}

	function run() {
		if (controller) return;
		const vbid = validateLink();

		if (!vbid) {
			setHelp("bad", "Bitte füge einen Link mit „vbid=…“ ein – du bekommst ihn über „Teilen“ auf bahn.de.");
			// Animation neu anstoßen, auch wenn die Klasse noch gesetzt ist.
			linkInput.classList.remove("shake");
			void linkInput.offsetWidth;
			linkInput.classList.add("shake");
			linkInput.focus();
			return;
		}

		markActive(null);
		start({ vbid }, readOptions());
	}

	/** source: { vbid } aus einem Link oder { verbindung } aus der erkannten Liste. */
	async function start(source, opts, conn, maxSplitPoints = QUICK_POINTS, multi = false) {
		lastRun = { source, opts, conn, maxSplitPoints, multi };
		if (!hintLine.hidden) {
			hintLine.hidden = true;
			chrome.storage.local.set({ seenHint: true });
		}
		placeDetail(conn);
		stationText = "";
		checkProgress = null;
		eta.endAt = 0;
		etaText.textContent = "";
		const comboBudget = !multi ? 0 : maxSplitPoints > QUICK_POINTS ? THOROUGH_COMBOS : QUICK_COMBOS;
		await learnReady;
		const etaTimer = setInterval(showEta, 1000);
		controller = new AbortController();
		if (conn) setConnState(conn, true);
		statusText.textContent = "Suche startet …";
		statusCount.textContent = "";
		dots = [];
		foundCount = 0;
		liveBest = null;
		foundText.replaceChildren();
		foundText.hidden = true;
		route.replaceChildren();
		moveTrain(0);
		setRunning(true);
		// Im Panel mitscrollen; neben der bahn.de-Liste bleibt die Seite, wo sie ist.
		if (detailHome === "panel") {
			statusBox.scrollIntoView({ block: "nearest", behavior: reducedMotion.matches ? "auto" : "smooth" });
		}

		try {
			const result = await Core.analyze({
				...source,
				delayMs: 0, // den Abstand regelt schon die Anfrage-Schleuse
				maxSplitPoints,
				maxCombos: comboBudget,
				multi,
				// Wer ausdrücklich mehr Tickets prüfen lässt, will es genau wissen: dann nicht früher aufhören.
				stopGain: multi ? 0 : Number(stopGain.value) || 0,
				priors: learnedPriors(),
				opts,
				api,
				onProgress,
				signal: controller.signal,
			});

			if (!result.stopped && dots.length > 0) {
				// Der Zug fährt noch ins Ziel ein, bevor das Ergebnis erscheint.
				dots.forEach((dot) => dot.classList.add("done"));
				stationText = "Fertig";
				statusText.textContent = stationText;
				etaText.textContent = "";
				moveTrain(1);
				if (!reducedMotion.matches) await wait(520);
			}
			setRunning(false);
			learnFrom(result);
			showTally();
			// Nur vollständige Ergebnisse merken; ein abgebrochenes lässt sich erneut prüfen.
			if (conn && !result.stopped) {
				conn.result = result;
				rememberResult(conn.journey, conn.opts, result);
			}
			if (result.stopped && !(result.stopped instanceof Core.CancelledError)) {
				// Angehalten (Pause, Ablehnung, Obergrenze): nach der Pause von selbst weiter.
				result.resumeAt = scheduleResume(guardOf(result.stopped), { source, opts, conn, maxSplitPoints, multi });
				if (conn) conn.partial = shownOptions(result)[0] ?? null;
			} else {
				if (!result.stopped) resumeTries = 0;
				if (conn) conn.partial = null;
			}
			renderResult(result, opts);
			// Was jetzt geladen ist, reicht oft schon für andere Fahrten der Liste.
			previewOthers();
			return !result.stopped;
		} catch (error) {
			const cancelled = error instanceof Core.CancelledError;
			setRunning(false);
			results.replaceChildren();
			reveal(cancelled ? note("warn", "Suche abgebrochen.") : problem(error));
			return false;
		} finally {
			clearInterval(etaTimer);
			eta.endAt = 0;
			controller = null;
			checkProgress = null;
			refreshChips();
			if (conn) setConnState(conn);
			updateAllButton();
			// Hat sich die Suche währenddessen geändert, jetzt die neue Liste laden.
			if (panel.classList.contains("open")) loadConnections();
		}
	}

	detect();
	setSettingsOpen(false);
	updateSummary();
	window.addEventListener("hashchange", detect);
	// Das Panel öffnet sich nur auf Wunsch (Knopf unten rechts oder Addon-Symbol): Auf der
	// Ergebnisliste sind die Knöpfe an den Fahrten der Weg, ohne die Seite zu verdecken.

	/** Jede Sekunde: neue Suche erkennen (bahn.de wechselt Seiten ohne Neuladen), Pause anzeigen. */
	function tick() {
		detect();
		maybeResume();
		const left = protect ? pause.until - Date.now() : 0;
		pauseBar.hidden = left <= 0;
		if (left > 0) {
			const seconds = Math.ceil(left / 1000);
			pauseText.textContent = `Schutzpause · noch ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
		}
	}
	setInterval(tick, 1000);

	chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
		// Der Hintergrunddienst fragt vor einem Update, ob das Addon hier gerade läuft.
		if (message?.type === "split-ticket:ping") {
			sendResponse({ ok: true });
			return;
		}
		if (message?.type !== "split-ticket:toggle") return;
		toggle();
		// Antwort, damit der Hintergrunddienst weiß, dass das Panel hier läuft.
		sendResponse({ ok: true });
	});
})();
