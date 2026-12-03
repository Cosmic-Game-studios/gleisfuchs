<div align="center">

<img src="split-ticket-addon/icons/icon-128.png" width="88" alt="">

# Gleisfuchs

**Findet auf bahn.de heraus, ob zwei Teil-Tickets zusammen weniger kosten als ein durchgehendes – für denselben Zug.**

Chrome-Addon · Manifest V3 · ohne eigenen Server · AGPL-3.0

<img src="docs/split-idee.svg" width="760" alt="Ein Zug fährt von Berlin nach München. Ein Ticket kostet im Beispiel 89,90 €, zwei Tickets mit Teilung in Leipzig zusammen 57,98 €.">

</div>

> [!IMPORTANT]
> Inoffizielles Werkzeug für den privaten Gebrauch. Gleisfuchs gehört weder zur Deutschen Bahn
> noch zum Projekt [BetterBahn](https://github.com/BetterBahn/betterbahn), von dem die Idee stammt.
> Für die Nutzung der Schnittstellen von bahn.de ist eine Erlaubnis der Deutschen Bahn AG nötig
> (siehe [Lizenz und Herkunft](#lizenz-und-herkunft)).

## Inhalt

- [Was Gleisfuchs macht](#was-gleisfuchs-macht)
- [Einrichten](#einrichten)
- [Benutzen](#benutzen)
- [So funktioniert es](#so-funktioniert-es)
- [Welche Schnittstellen von bahn.de das Addon anspricht](#welche-schnittstellen-von-bahnde-das-addon-anspricht)
- [Schutzmaßnahmen](#schutzmaßnahmen)
- [Was im Browser gespeichert wird](#was-im-browser-gespeichert-wird)
- [Noch mehr sparen](#noch-mehr-sparen)
- [Typische Verspätung](#typische-verspätung)
- [Gut zu wissen](#gut-zu-wissen)
- [Für Entwickler](#für-entwickler)
- [Lizenz und Herkunft](#lizenz-und-herkunft)

## Was Gleisfuchs macht

Sparpreise der Bahn hängen an der Auslastung einzelner Abschnitte. Deshalb kostet eine Fahrt
manchmal weniger, wenn man sie an einem Zwischenhalt in zwei Tickets teilt – obwohl man im
selben Zug sitzen bleibt. Von Hand herauszufinden, an welchem Halt das klappt, heißt: jede
Teilstrecke einzeln suchen. Das nimmt Gleisfuchs ab.

- Jede Fahrt in der Ergebnisliste von bahn.de bekommt einen Knopf **Split-Sparpreis**.
- Ein Klick prüft die aussichtsreichsten Teilungsbahnhöfe und zeigt das Ergebnis direkt an
  der Fahrt: **Spare 31,92 €** oder **Kein Split-Vorteil**.
- Die Teil-Tickets öffnen sich auf Wunsch als ganz normale Buchung auf bahn.de. Gekauft wird
  dort, nicht im Addon.
- Es gibt keinen Server: Das Addon läuft nur in deinem Browser. Es spricht mit bahn.de und
  sieht – abschaltbar – auf GitHub nach, ob es eine neuere Version gibt.

<div align="center">
<img src="docs/demo.gif" width="720" alt="Bildschirmaufnahme: Klick auf Split-Sparpreis, die Suche läuft Bahnhof für Bahnhof, am Ende steht Spare 31,92 € mit zwei Tickets über Leipzig.">
<br><sub>Aufnahme der Vorschau-Seite (<code>test/vorschau.html</code>): nachgestellte Ergebnisliste mit erfundenen Preisen, doppelte Geschwindigkeit.</sub>
</div>

## Einrichten

Du brauchst Chrome (oder einen Browser auf Chromium-Basis wie Edge oder Brave). Das Addon steht
nicht im Chrome Web Store, es wird als Ordner geladen. Das dauert etwa zwei Minuten.

1. **Herunterladen:** Auf GitHub oben auf **Code → Download ZIP** klicken und die Datei
   entpacken. Wer Git benutzt: `git clone https://github.com/Cosmic-Game-studios/gleisfuchs.git`
2. **Erweiterungen öffnen:** In die Adresszeile `chrome://extensions` eingeben.
3. **Entwicklermodus einschalten:** der Schalter oben rechts.
4. **Entpackte Erweiterung laden** wählen und den Ordner **`split-ticket-addon`** auswählen
   (nicht den übergeordneten Ordner).
5. **bahn.de neu laden:** Tabs, die schon offen waren, einmal neu laden.

Fertig. Auf [bahn.de](https://www.bahn.de) erscheint unten rechts der Knopf **Gleisfuchs**.
Tipp: Über das Puzzle-Symbol in Chrome lässt sich das Addon-Symbol anheften.

**Einmal einstellen** (Knopf **Gleisfuchs** → Regler-Symbol):

| Einstellung | Bedeutung | Standard |
| --- | --- | --- |
| BahnCard, Klasse, Alter | Damit die Preise der Teil-Tickets zu deinen passen. Das Alter steht nicht in der Adresse von bahn.de und lässt sich hier ergänzen. | keine, 2. Klasse |
| Deutschlandticket | Teilstrecken im Nahverkehr zählen dann mit 0 €. | aus |
| Teilung zeigen bei Ersparnis | jede, ab 5 €, ab 10 € oder ab 10 % | jede |
| Suche früher beenden | Wäre voraussichtlich nur noch weniger zu holen, endet die Suche. | unter 1 € |
| Abstand zwischen Anfragen | 1,5, 3 oder 5 Sekunden. Größer ist langsamer, wird aber seltener abgelehnt. | 3 Sekunden |
| Schutzpause | Wartet nach einer Ablehnung von bahn.de, statt weiterzufragen. | an |
| Typische Verspätung | Zeigt Durchschnittswerte je Fernzug in der Liste. | an |
| Auf GitHub nach Updates sehen | Vergleicht alle sechs Stunden die eigene Version mit der auf GitHub. | an |

**Entfernen:** auf `chrome://extensions` beim Addon auf „Entfernen“; damit ist auch alles
Gespeicherte weg.

### Aktualisieren

Das Addon vergleicht sich selbst mit GitHub. Gibt es dort eine neuere Version, trägt das
Addon-Symbol das Abzeichen **neu**, und in den Einstellungen steht zum Beispiel
„Version 1.20.0 ist auf GitHub verfügbar“.

Ganz von selbst einspielen kann ein Addon, das als Ordner geladen ist, eine neue Version
nicht: Chrome erlaubt Erweiterungen weder, ihren eigenen Ordner zu überschreiben, noch
Programmcode aus dem Netz nachzuladen. Deshalb holt ein kleines Skript die Dateien, und das
Addon erledigt den Rest:

```mermaid
flowchart LR
    G[("GitHub<br/>main")] -- "stündlich:<br/>tools/update" --> O["Ordner auf<br/>deinem Rechner"]
    O -- "Addon sieht alle 5 Minuten nach:<br/>neuere Version im Ordner?" --> A["Addon lädt<br/>sich selbst neu"]
    G -. "alle 6 Stunden:<br/>nur Versionsnummer" .-> H["Hinweis im Addon:<br/>Abzeichen „neu“"]
```

**Einmal einrichten, danach automatisch** (Windows, im Ordner von Gleisfuchs):

```powershell
powershell -ExecutionPolicy Bypass -File tools\update.ps1 -Einrichten
```

Das legt in der Windows-Aufgabenplanung die Aufgabe „Gleisfuchs Update“ an, die jede Stunde
die neueste Fassung holt. `-Entfernen` schaltet sie wieder ab. Auf macOS und Linux dasselbe
mit `tools/update.sh`, zum Beispiel stündlich per cron: `0 * * * * /pfad/zu/gleisfuchs/tools/update.sh`

**Oder von Hand:** `tools\update.ps1` bzw. `tools/update.sh` einmal ausführen (ohne Git lädt
das Skript die ZIP-Datei und ersetzt den Addon-Ordner) – oder wie beim Einrichten die ZIP-Datei
laden und den Ordner ersetzen.

Liegt die neue Fassung im Ordner, lädt sich das Addon innerhalb von fünf Minuten selbst neu.
Ist gerade ein bahn.de-Tab offen, wartet es damit, um keine Suche und keine Buchung zu stören:
In den Einstellungen steht dann „Version … liegt bereit · Jetzt aktivieren“.

Gut zu wissen: Das automatische Update führt aus, was im Hauptzweig dieses Repositorys steht.
Wer das nicht möchte, richtet die Aufgabe nicht ein und aktualisiert von Hand. Für den
Vergleich ruft das Addon nur die öffentliche Datei `manifest.json` von
`raw.githubusercontent.com` ab – ohne Kennung und ohne Daten über dich oder deine Suchen.

## Benutzen

1. Auf [bahn.de](https://www.bahn.de) wie gewohnt eine Verbindung suchen.
2. In der Ergebnisliste trägt jede Fahrt oben in der Preisspalte den Knopf
   **Split-Sparpreis**. Er liegt über der Seite: Die Liste wird dadurch nicht länger, nichts
   verrutscht. Erst ein Klick fragt bei bahn.de an.
3. Während der Suche zeigt der Knopf die geschätzte Restzeit („Noch ca. 20 Sek.“) und eine
   feine Linie für den Fortschritt. Findet das Addon unterwegs schon etwas, steht es sofort da
   („Spare 31,92 € · noch 15 Sek.“).
4. Danach steht dort das Ergebnis: **Spare 31,92 €**, **Kein Split-Vorteil** oder – bei Fahrten
   ohne Gesamtpreis – der Preis der Teil-Tickets. Es bleibt eine Viertelstunde stehen, auch
   nach dem Neuladen.
5. Die Einzelheiten erscheinen neben der Fahrt: neuer Preis, Ersparnis, eine Zeichnung der
   Aufteilung und die Knöpfe zum Buchen. Ein zweiter Klick, ein Klick daneben oder Esc
   schließt sie; eine laufende Suche geht weiter.
6. **Beide Tickets öffnen** öffnet die Teil-Tickets in neuen Tabs auf bahn.de. Gekauft wird
   dort wie gewohnt, eins nach dem anderen. Reisende und BahnCard stellst du dort ein.

Jedes Ergebnis sagt, wie sicher die Aufteilung ist:

- **Kein Anschlussrisiko** (blau): An jedem Teilungsbahnhof bleibst du im selben Zug sitzen.
- **Umstieg mit getrennten Tickets** (bernstein): Verpasst du dort wegen Verspätung den
  Anschluss, bist du nicht automatisch abgesichert. Etwas Puffer einplanen.

<details>
<summary><b>Mehr zur Bedienung</b> (Angebotsseite, Panel, Link einfügen, drei und mehr Tickets)</summary>

- **Angebotsseite:** Auch auf der nächsten Seite von bahn.de („Angebot wählen“) steht der Knopf
  unter der Überschrift – mit dem schon gefundenen Ergebnis oder zum Prüfen auf Tippen. Den
  Knopf gibt es nur für einfache Fahrten, die vorher in der Ergebnisliste zu sehen waren.
- **Panel:** Der Knopf **Gleisfuchs** unten rechts (oder das Addon-Symbol) öffnet das Fenster
  mit Einstellungen, Tagesübersicht (günstigster Preis je Tageszeit) und „Alle prüfen“.
  Die Liste dort holt das Addon nur dann mit einer eigenen Anfrage, wenn bahn.de sie nicht
  schon selbst geladen hat; Filter wie „nur Nahverkehr“ übernimmt es nicht.
- **Welche Zeile ist welche Fahrt?** Das erkennt das Addon an Abfahrt, Ankunft, Zügen und
  Reisetag aus den Antworten, die bahn.de selbst geladen hat – auch für „Früher“ und „Später“.
  Ist das nicht eindeutig, bekommt die Zeile lieber keinen Knopf.
- **Mit einem Link:** bei einer Verbindung **Teilen** wählen und den Link (mit `vbid=…`) über
  „Stattdessen einen Link einfügen“ eintragen.
- **Drei und mehr Tickets:** Zuerst prüft das Addon nur Aufteilungen in zwei Tickets. Mehr
  kostet weitere Anfragen und kommt deshalb nur auf Wunsch: „Auch drei und mehr Tickets
  prüfen“. Was schon geholt ist, bleibt gemerkt; die Prüfung beginnt nicht von vorn.
- **Mindestersparnis:** Kleinere Funde zeigt der Knopf als „Spart nur 3,93 €“ statt als Angebot.
- **Andere Fahrten der Liste:** Nach einer Suche rechnet das Addon für die übrigen Fahrten mit
  den schon bekannten Preisen nach – ohne Anfrage. Findet es eine Ersparnis, zeigt der Knopf
  „Spare mind. 31,92 €“ (weiß mit blauem Rand). Ein Klick prüft die Fahrt dann vollständig.
- **Einzelne Tickets:** Ein Klick auf eine Zeile der Ticketliste öffnet genau dieses Ticket auf
  bahn.de, danach trägt sie einen Haken. Gilt eine Teilstrecke mit dem Deutschlandticket, gibt
  es nur den Knopf für das andere Ticket.

</details>

## So funktioniert es

Das Addon besteht aus zwei kleinen Teilen in der Seite und einer Rechenlogik ohne Netzzugriff:

```mermaid
flowchart LR
    subgraph Tab["Dein bahn.de-Tab"]
        Seite["bahn.de<br/>(die Seite selbst)"]
        Bruecke["Mitleser<br/>page-bridge.js"]
        Addon["Oberfläche und Schleuse<br/>content.js"]
        Kern["Rechenlogik<br/>core.js"]
        Speicher[("Gedächtnis<br/>im Browser")]
    end
    Server[("Server von bahn.de")]

    Seite -- "sucht, blättert, bucht" --> Server
    Seite -. "Antworten, nur lesend" .-> Bruecke
    Bruecke -. "Fahrten und Preise" .-> Addon
    Addon <--> Speicher
    Addon <--> Kern
    Addon -- "nur was noch fehlt:<br/>einzeln, mit Abstand" --> Server
```

### 1. Mitlesen statt doppelt fragen

Wenn du auf bahn.de suchst, lädt die Seite ohnehin Fahrten und Preise. Der Mitleser
(`page-bridge.js`) hört bei diesen Antworten zu und reicht sie ans Addon weiter. Anfragen und
Antworten der Seite laufen dabei unverändert weiter – nichts wird verändert, verzögert oder
zusätzlich angefragt. Mitgelesen wird:

| Was die Seite lädt | Wofür das Addon es nutzt |
| --- | --- |
| Ergebnisliste, auch „Früher“ und „Später“ | Zeilen erkennen, Gesamtpreis kennen, **jede Fahrt mit Preis ins Gedächtnis** (neu) |
| „Unsere Bestpreise anzeigen“ (Tagesübersicht) | alle Züge des Tages auf der Strecke, ohne eigene Anfrage |
| Einzelne Fahrt mit aktuellem Preis, etwa nach dem Klick auf eine Fahrt (neu) | frischer Preis für genau diese Fahrt |
| Laufweg eines Zuges, etwa beim Aufklappen einer Fahrt (neu) | „Ticket über das Ziel hinaus“ muss den Laufweg nicht mehr selbst holen |
| Ob die Seite gerade lädt (nur „läuft“/„fertig“, ohne Adresse und Inhalt) | Das Addon wartet so lange mit eigenen Anfragen |

### 2. Das Gedächtnis

Jede Fahrt mit Preis, die irgendeine Antwort von bahn.de enthielt – egal ob auf eine Anfrage
des Addons oder der Seite –, merkt sich das Addon eine Stunde lang, abgelegt nach Start, Ziel,
Reisetag, Klasse und Reisenden. Braucht eine Suche später genau diese Fahrt (dieselben Züge,
dieselben Zeiten), steht ihr Preis schon da und die Anfrage entfällt. Das Gedächtnis bleibt
über das Neuladen der Seite und über andere bahn.de-Tabs erhalten.

Vor jeder Suche schaut das Addon zuerst dort nach. Was es findet, steht sofort im Ergebnis –
noch vor der ersten Anfrage. Unter dem Ergebnis steht dann zum Beispiel
„3 Preise schon bekannt, ohne Anfrage · 2 Anfragen gespart“.

### 3. Die Suche

Die Strecke ist ein Graph: Start, Teilungsbahnhöfe und Ziel sind Knoten, jedes Teil-Ticket ist
eine Kante mit seinem Preis, und die günstigste Aufteilung ist der kürzeste Weg vom Start zum
Ziel. Weil jeder unbekannte Preis eine Anfrage kostet, fragt das Addon gezielt:

```mermaid
flowchart TD
    A["Klick auf Split-Sparpreis"] --> B["Teilungsbahnhöfe auswählen<br/>(Umstieg, Grenze, große Knoten, Mitte)"]
    B --> C["Gedächtnis: Welche Preise<br/>sind schon bekannt?"]
    C --> D{"Nächster Bahnhof:<br/>welches Ticket zuerst?"}
    D --> E["das schon bekannte,<br/>sonst das längere"]
    E --> F{"Kann das andere Ticket<br/>das Ergebnis noch verbessern?"}
    F -- "nein" --> G["Anfrage gespart"]
    F -- "ja" --> H["eine Anfrage:<br/>alle Züge des Tages auf der Teilstrecke"]
    H --> I["Preis merken,<br/>besten Weg neu rechnen"]
    G --> D
    I --> D
    D -- "alle Bahnhöfe geprüft" --> J["Ergebnis: günstigste Aufteilung"]
```

- **Auswahl der Bahnhöfe:** Vorrang haben Umsteigebahnhöfe, Grenzbahnhöfe (etwa Salzburg,
  Basel, Bad Schandau, Venlo), große Knoten wie Frankfurt, Mannheim oder Hannover, Halte mit
  längerem Aufenthalt und Bahnhöfe nahe der Streckenmitte. Die Schnellprüfung nimmt 5, „Weitere
  Teilungsbahnhöfe durchsuchen“ bis zu 12.
- **Eine Anfrage je Teilstrecke:** Sie holt alle Züge des Tages auf dieser Teilstrecke und
  gilt damit auch für jede andere Fahrt der Liste. Fehlt darin genau der gesuchte Zug, folgt
  eine gezielte zweite Anfrage.
- **Reihenfolge der Bahnhöfe:** zuerst die, die bisher am günstigsten waren, dann Umsteige-,
  Grenz- und Knotenbahnhöfe. Ein früher guter Fund erspart bei den übrigen Anfragen.
- **Das längere Ticket zuerst** (neu): Je Bahnhof fragt das Addon zuerst das Ticket, dessen
  Preis schon bekannt ist, sonst das längere – es ist meist das teurere. Kostet es allein so
  viel wie die bisher beste Lösung, entfällt die Anfrage für das andere.
- **Früher beenden gilt von Anfang an** (neu): Müsste das zweite Ticket unwahrscheinlich
  billig sein, damit sich die Teilung noch lohnt (weniger als 30 % seines Anteils nach Fahrzeit
  plus 3 % des Gesamtpreises), fragt das Addon es nicht an. An Umsteige- und Grenzbahnhöfen gilt
  das nicht, denn dort sind solche Preise üblich. Mit der Einstellung „Nie“ entfällt diese Regel.
- **Ein Teilstück, das selbst geschenkt nichts verbessern könnte, fragt es nie an.**
- **Drei und mehr Tickets** (auf Wunsch): Das Addon wählt immer das Teilstück, das nach den
  bekannten Preisen am meisten verspricht, und rechnet nach jeder Antwort neu. Diese
  ausdrückliche Prüfung hört nicht früher auf.
- **Obergrenze je Fahrt:** höchstens 10 gesuchte Teilstrecken, mit drei und mehr Tickets 14
  (bei „Weitere Teilungsbahnhöfe durchsuchen“ 24 bzw. 32).
- **Lernen:** Das Addon merkt sich lokal, wie teuer Teilstrecken zwischen zwei Bahnhöfen im
  Verhältnis zur Fahrzeit waren (höchstens 300 Paare, 60 Tage). Das bestimmt nur, was es zuerst
  fragt – nie, was es auslässt.

### Wie viel schneller ist das?

Die Dauer einer Suche ist fast nur Wartezeit zwischen den Anfragen (Standard: 3 Sekunden).
Schneller wird sie also nur durch **weniger Anfragen** – der Abstand bleibt, wie er ist.
`test/search-bench.js` spielt die Suche über 1600 erfundene Preisgefüge durch (vier Muster, je
200 Fälle, zwei Prüftiefen), mit den Standardeinstellungen und leerem Gedächtnis:

| Prüfung | Preisgefüge | Anfragen vorher | Anfragen jetzt | Unterschied |
| --- | --- | ---: | ---: | ---: |
| Schnell (5 Bahnhöfe) | anteilig (Teilen lohnt nie) | 10,0 | 10,0 | – |
| | Sockelpreis je Ticket | 9,7 | 9,0 | −7 % |
| | Auslastung einzelner Abschnitte | 9,4 | 7,9 | −16 % |
| | ein günstiger Knoten | 8,7 | 8,0 | −8 % |
| Gründlich (12 Bahnhöfe) | anteilig | 24,0 | 20,0 | −17 % |
| | Sockelpreis je Ticket | 23,6 | 18,8 | −20 % |
| | Auslastung einzelner Abschnitte | 22,8 | 15,4 | −32 % |
| | ein günstiger Knoten | 22,3 | 17,9 | −20 % |

In allen 1600 Fällen fand die Suche dieselbe Aufteilung wie vorher. Das sind erfundene
Preisgefüge, keine Messung auf bahn.de; echte Preise können sich anders verhalten. Das
Gedächtnis kommt noch dazu: In der Vorschau oben braucht die erste Fahrt 6 Anfragen, die
zweite Fahrt derselben Liste nur noch 2.

## Welche Schnittstellen von bahn.de das Addon anspricht

Das Addon benutzt dieselben Adressen, die die Internetseite von bahn.de selbst benutzt. Es
gibt dafür keine öffentliche Beschreibung der Bahn; die Formate sind an
[db-vendo-client](https://github.com/public-transport/db-vendo-client) angelehnt. Alle
Anfragen gehen an `https://www.bahn.de/web/api/…` (auf int.bahn.de entsprechend), also an
denselben Server, auf dem du gerade bist. Die einzige Anfrage an eine andere Adresse ist der
Versionsvergleich mit GitHub (siehe [Aktualisieren](#aktualisieren)).

| Adresse | Art | Wozu | Wann |
| --- | --- | --- | --- |
| `angebote/tagesbestpreis` | POST | Alle Züge eines Tages auf einer Teilstrecke samt günstigstem Preis | Bei einer Prüfung: eine Anfrage je unbekannter Teilstrecke. Für die Tagesübersicht im Panel. |
| `angebote/fahrplan` | POST | Verbindungen ab einer Uhrzeit | Nur als Ersatz, wenn die Tagesabfrage genau den gesuchten Zug nicht enthält. Für die Liste im Panel, falls die Seite sie nicht schon geladen hat. |
| `angebote/verbindung/teilen` | POST | Link zu genau einer Fahrt (dieselbe Funktion wie „Teilen“) | Erst beim Klick auf ein Ticket oder auf „Beide Tickets öffnen“. Je Abschnitt nur einmal. |
| `reiseloesung/fahrt?journeyId=…` | GET | Laufweg eines Zuges (alle Halte) | Nur beim Klick auf „Ticket über das Ziel hinaus prüfen“ – und nur, wenn er nicht schon bekannt ist. |
| `angebote/verbindung/{vbid}` und `angebote/recon` | GET, POST | Eine Fahrt aus einem „Teilen“-Link laden | Nur, wenn du selbst einen Link einfügst. |

So sieht eine Anfrage aus:

- Sie geht per `fetch` aus dem bahn.de-Tab, mit deiner normalen Sitzung (`credentials: same-origin`).
- Mitgeschickt werden nur `Accept` und `Content-Type` – keine eigenen Kennungen, keine
  nachgebauten Kopfzeilen, kein veränderter Browser-Name.
- Im Inhalt stehen Start, Ziel, Zeitpunkt, Klasse, Reisende (Alter, BahnCard) und ob ein
  Deutschlandticket vorhanden ist – dasselbe, was die Suche von bahn.de auch schickt.
- Nach 20 Sekunden ohne Antwort gilt sie als gescheitert.

Was das Addon **nicht** tut: Es bucht nichts, meldet sich nirgends an, liest keine
Zahlungs- oder Kontodaten und schickt nichts über dich oder deine Suchen an andere Server. Die
einzigen Berechtigungen sind `storage` (Einstellungen und Gedächtnis), `activeTab` (Klick auf
das Addon-Symbol) und `alarms` (Zeitgeber für die Update-Prüfung).

## Schutzmaßnahmen

Gleisfuchs soll sich auf bahn.de so zurückhaltend verhalten wie ein geduldiger Mensch, der
dieselben Suchen von Hand macht – und sofort aufhören, wenn bahn.de das signalisiert. Eine
Erlaubnis der Deutschen Bahn ersetzt das nicht.

<div align="center">
<img src="docs/anfrage-schleuse.svg" width="760" alt="Anfragen gehen einzeln mit drei Sekunden Abstand raus. Lädt die Seite selbst, wartet das Addon. Lehnt bahn.de ab, folgt eine Schutzpause.">
</div>

**So wenig wie möglich fragen**

- Erst ein Klick löst Anfragen aus. Von selbst fragt das Addon nichts.
- Was die Seite schon geladen hat, wird mitgelesen statt neu angefragt (siehe oben).
- Züge eines Tages auf einer Teilstrecke und alle gesehenen Fahrten bleiben eine Stunde
  gemerkt, fertige Ergebnisse eine Viertelstunde – über Neuladen und andere Tabs hinweg.
- Je Fahrt gilt eine feste Obergrenze an Teilstrecken (siehe oben). „Alle prüfen“ beginnt mit
  den Fahrten, für die aus schon bekannten Preisen die größte Ersparnis feststeht.
- „Teilen“-Links für denselben Abschnitt und Laufwege desselben Zuges holt das Addon nur einmal.

**Langsam und nacheinander**

- Nie zwei Anfragen gleichzeitig. Zwischen zwei Anfragen liegt ein fester Abstand: Standard
  3 Sekunden, wählbar 1,5 oder 5. Er gilt über alle bahn.de-Tabs gemeinsam.
- **Eigene Obergrenze:** höchstens 40 Anfragen in 10 Minuten, über alle Tabs. Ist sie
  erreicht, wartet das Addon, bis wieder Platz für eine kurze Suche ist.
- **Die Seite geht vor:** Lädt bahn.de gerade selbst etwas (weil du suchst, blätterst oder
  buchst), wartet das Addon, bis das fertig ist, und hält danach denselben Abstand ein.
- Im Hintergrund-Tab fragt das Addon nichts von selbst an: Weitermachen nach einer Pause und
  „Alle prüfen“ warten, bis du wieder hinschaust. Ohne Internetverbindung geht nichts raus.

**Sofort aufhören, wenn bahn.de ablehnt**

- **Schutzpause** (Standard: an): Lehnt bahn.de eine Anfrage ab (Status 429, 403 oder 452)
  und sagt dabei, wie lange zu warten ist („Retry-After“), wartet das Addon genau so lange.
  Sonst wartet es 5 Minuten. Lehnt bahn.de danach immer noch ab, verdoppelt sich die Wartezeit
  (10, 20, höchstens 40 Minuten); eine erfolgreiche Anfrage setzt sie zurück.
- **Danach langsamer:** Nach einer Ablehnung verdoppelt sich der Abstand zwischen Anfragen
  (höchstens auf das Vierfache) und halbiert sich erst nach 20 erfolgreichen Anfragen wieder.
- **Gesperrter Browser:** Zeigt bahn.de die Seite „Fehler beim Zugriff“ – oder wird eine
  Anfrage dorthin umgeleitet –, stellt das Addon seine Anfragen eine Weile ganz ein.
- **Störung bei bahn.de:** Nach drei Fehlschlägen in Folge (Fehler 5xx oder keine Antwort)
  fragt das Addon zwei Minuten lang gar nicht und macht danach von selbst weiter.
- Nach drei Ablehnungen hintereinander hört das Addon von selbst auf.

**Ehrlich bleiben**

- Das Addon verschleiert nichts und umgeht keinen Schutz von bahn.de: keine Zufallspausen, die
  einen Menschen vortäuschen, keine gefälschten Kopfzeilen, keine wechselnden Adressen, kein
  Lösen von Sicherheitsabfragen.
- Im Panel steht während einer Pause die Restzeit. „Jetzt versuchen“ überspringt sie einmal;
  die Schutzpause lässt sich in den Einstellungen ausschalten – auf eigene Verantwortung, denn
  jeder Versuch während einer Sperre kann sie verlängern.

<details>
<summary><b>Was nach einer Pause passiert</b></summary>

- Wird eine Suche wegen Schutzpause, Ablehnung oder Obergrenze angehalten, zeigt der Knopf an
  der Fahrt „Weiter um 17:29“ (ein Zwischenfund steht im Fenster), und das Ergebnis erscheint
  später ohne weiteren Klick. Schon geholte Preise bleiben gemerkt, die Suche fängt nicht von
  vorn an. „Nicht automatisch weitermachen“ hält sie an.
- Klickst du während einer Pause auf eine andere Fahrt, wird diese vorgemerkt (die zuletzt
  angeklickte gilt).
- Lehnt bahn.de gerade ab, zeigt das Addon notfalls die Fahrten, die die Seite schon hat.

</details>

## Was im Browser gespeichert wird

Alles bleibt lokal im Speicher der Erweiterung (`chrome.storage.local`). Nichts davon verlässt
deinen Browser; das Addon sendet keine Daten an andere Server.

| Was | Wie lange |
| --- | --- |
| Einstellungen (BahnCard, Klasse, Alter, Abstand …) | bis du sie änderst |
| Züge eines Tages je Teilstrecke und gesehene Fahrten mit Preis | 1 Stunde |
| Fertige Ergebnisse | 15 Minuten |
| Zeitpunkte der eigenen Anfragen (für Abstand und Obergrenze) | 10 Minuten |
| Stand der Schutzpause | bis zur nächsten erfolgreichen Anfrage |
| Gelernte Preisverhältnisse je Bahnhofspaar, Zähler der Suchen | 60 Tage, höchstens 300 Paare |
| Neueste Versionsnummer von GitHub und Zeitpunkt der Prüfung | bis zur nächsten Prüfung |

Ein gemerkter Preis kann also bis zu einer Stunde alt sein. Den aktuellen zeigt bahn.de beim
Buchen.

## Noch mehr sparen

Unter dem Ergebnis steht eingeklappt **Noch mehr sparen** mit der Zahl der Tipps. Die meisten
kosten keine Anfrage, denn sie rechnen nur mit dem, was schon bekannt ist:

- **Andere Abfahrt am selben Tag:** Kostet eine andere Fahrt aus der Liste durchgehend
  mindestens 5 € weniger als das Beste für diese Fahrt, nennt das Addon sie (höchstens
  zwei). „Zur Fahrt“ scrollt zu ihrer Zeile.
- **Andere Züge auf den Teilstücken:** Jede Antwort von bahn.de enthält alle Züge des Tages
  auf dem Teilstück. Das Addon kombiniert sie je Teilungsbahnhof – der erste, der zweite oder
  beide Züge können andere sein (bis 90 Minuten früher los bzw. später an, mit mindestens
  10 Minuten zum Umsteigen). Das kostet keine weitere Anfrage. Die zwei günstigsten stehen
  hier, mit neuer Abfahrts- oder Ankunftszeit und dem Hinweis auf den Umstieg mit getrennten
  Tickets. Sie ändern nie das Hauptergebnis; „Ansehen“ zeigt die Tickets dazu.
- **Günstigste, Sicherste, Schnellste:** Gibt es etwas abzuwägen, steht über dem Ergebnis
  eine kleine Auswahl mit Preis, Reisedauer und Anschluss. „Sicherste“ erscheint, wenn eine
  Möglichkeit ganz ohne Anschlussrisiko auskommt oder der Anschluss mindestens 10 Punkte
  öfter klappt; „Schnellste“ ab 10 Minuten kürzerer Fahrt. Die Zahlen zum Anschluss sind
  Schätzungen (siehe „Typische Verspätung“), keine Vorhersage.
- **Ticket über das Ziel hinaus:** Manchmal kostet ein Ticket bis zu einem späteren Halt
  desselben Zuges weniger als bis zum Ziel. Der Link „Ticket über das Ziel hinaus prüfen“
  fragt den Laufweg des letzten Zuges ab und prüft bis zu zwei Halte dahinter (große Bahnhöfe
  zuerst) – höchstens fünf Anfragen, deshalb nur auf Klick. Gezeigt wird es ab 3 € Vorteil.
  Du steigst am eigentlichen Ziel aus, der Rest verfällt. Ob das bei deinem Ticket erlaubt
  ist, steht in den Beförderungsbedingungen; das Addon kann das nicht prüfen.
- **BahnCard 25:** Ist keine BahnCard eingetragen, steht dort, was sie auf diese Fahrt etwa
  bringen würde (ein Viertel des Preises, ab 10 €). Der Preis der Karte ist nicht eingerechnet.

## Typische Verspätung

Auf der Ergebnisliste von bahn.de steht neben den Fahrzeiten zu jedem Fernzug seine
typische Verspätung, zum Beispiel „⌀ +10 Min Verspätung“. Mit der Maus darüber erscheinen
Durchschnitt, Anteil pünktlicher Halte und der Datenstand. Abschaltbar in den Einstellungen
des Addons (Regler-Symbol).

- Es sind Durchschnittswerte der letzten drei Monate, keine Vorhersage für den Reisetag.
- Bei Fahrten mit Umstieg zählt der letzte Zug, weil er die Ankunft bestimmt.
- Regionalzüge fehlen: Ihre Liniennamen gibt es in vielen Regionen mehrfach.
- Die Tabelle liegt im Addon (`src/delay-data.js`); dafür geht keine Anfrage ins Netz.
- Quelle: offene Daten der Deutschen Bahn im Datensatz
  [piebro/deutsche-bahn-data](https://huggingface.co/datasets/piebro/deutsche-bahn-data)
  (CC BY 4.0). Neu erzeugen mit `tools/build-delay-data.py`.

## Gut zu wissen

- Die Preise kommen von bahn.de und können sich bis zur Buchung ändern.
- Bei mehreren Tickets gelten die Fahrgastrechte für jedes Ticket einzeln. Liegt der
  Teilungspunkt an einem Umsteigebahnhof, ist ein verpasster Anschluss nicht abgesichert.
  Bei einer Teilung im selben Zug bleibst du einfach sitzen.
- Eine Suche dauert meist eine halbe Minute; der Knopf zeigt die geschätzte Restzeit. Ist
  schon viel bekannt, geht es schneller.
- Der Knopf erscheint nicht? Tab neu laden. Bei Fahrten, die das Addon nicht eindeutig
  erkennt, lässt es ihn absichtlich weg.
- „Schutzpause läuft“ oder „Eigene Obergrenze erreicht“ ist kein Fehler: Das Addon wartet und
  macht von selbst weiter.

## Für Entwickler

| Datei | Zweck |
| --- | --- |
| `split-ticket-addon/manifest.json` | Addon-Beschreibung (Manifest V3) |
| `split-ticket-addon/src/core.js` | Rechenlogik ohne Netz und ohne Seite: Teilungspunkte, Zugabgleich, Suche, Preise, Deutschlandticket |
| `split-ticket-addon/src/content.js` | Oberfläche, Anfrage-Schleuse, Gedächtnis und Schutzpause auf bahn.de |
| `split-ticket-addon/src/page-bridge.js` | Liest im Seitenkontext die Antworten von bahn.de mit |
| `split-ticket-addon/src/delays.js`, `delay-data.js` | Typische Verspätung je Fernzug |
| `split-ticket-addon/src/background.js` | Klick auf das Addon-Symbol, Tickets in neuen Tabs öffnen, Update-Prüfung |
| `tools/update.ps1`, `tools/update.sh` | Holt die neueste Fassung von GitHub in den Ordner |
| `test/core.test.js` | Tests der Rechenlogik mit einer aufgezeichneten bahn.de-Antwort |
| `test/vorschau.html` | Oberfläche mit erfundenen Daten, ohne bahn.de |
| `test/search-bench.js` | Vergleichsmessung der Suche: Anfragen und Treffer über viele erfundene Preisgefüge |
| `test/prior-bench.js` | Vergleichsmessung fürs Lernen |
| `docs/` | Bilder und Animationen für diese Seite |

```sh
node --test test/core.test.js                              # Tests
node test/search-bench.js '{"multi":false,"stopGain":1}'   # Messung mit den Standardeinstellungen
node test/search-bench.js                                  # Messung mit drei und mehr Tickets
```

Für die Vorschau einen beliebigen lokalen Webserver im Hauptordner starten (zum Beispiel
`npx serve`) und `/test/vorschau.html` öffnen. Sie beantwortet alle Anfragen selbst mit
erfundenen Verbindungen; bahn.de wird dabei nicht berührt.

## Lizenz und Herkunft

AGPL-3.0-only, siehe `split-ticket-addon/LICENSE`. Kurz gesagt: Jeder darf Gleisfuchs
kostenlos nutzen, verändern und weitergeben. Wer es weitergibt oder als Dienst anbietet –
auch gegen Geld –, muss den vollständigen Quelltext unter derselben Lizenz kostenlos
offenlegen. Maßgeblich ist allein der Lizenztext.

Das Verfahren und die Tabelle der
IC-Strecken mit Deutschlandticket stammen aus BetterBahn (AGPL-3.0-only, Lukas Weihrauch
und Mitwirkende). Die Anfrageformate der bahn.de-Schnittstelle sind an
[db-vendo-client](https://github.com/public-transport/db-vendo-client) (ISC) angelehnt;
von dort stammt auch die Testaufzeichnung in `test/fixtures`.

BetterBahn weist darauf hin, dass für die Nutzung der Bahn-Schnittstellen eine Erlaubnis
der Deutschen Bahn AG nötig ist. Das gilt auch hier – deshalb ist das Addon nicht für den
Chrome Web Store gedacht.
