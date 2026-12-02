# Gleisfuchs – Split-Tickets finden (Chrome-Addon)

Prüft für eine Verbindung auf bahn.de, ob zwei Teil-Tickets zusammen günstiger sind als
ein durchgehendes Ticket – dieselbe Idee wie [BetterBahn](https://github.com/BetterBahn/betterbahn),
aber als Addon direkt im Browser.

Inoffizielles Werkzeug für den privaten Gebrauch. Es gehört weder zur Deutschen Bahn noch
zum BetterBahn-Projekt.

## Installieren

1. In Chrome `chrome://extensions` öffnen.
2. Oben rechts den **Entwicklermodus** einschalten.
3. **Entpackte Erweiterung laden** wählen und den Ordner `split-ticket-addon` auswählen.
4. Bereits offene bahn.de-Tabs einmal neu laden.

## Benutzen

1. Auf [bahn.de](https://www.bahn.de) wie gewohnt eine Verbindung suchen.
2. In der Ergebnisliste von bahn.de trägt jede Fahrt oben in der Preisspalte einen kleinen
   Knopf **Split-Sparpreis** in der Farbe des Addons. Er liegt über der Seite: Die Liste
   wird dadurch nicht länger, nichts verrutscht. Erst ein Klick fragt bei bahn.de an.
3. Während der Suche zeigt der Knopf, wie lange es noch etwa dauert („Noch ca. 20 Sek.“),
   und eine feine Linie für den Fortschritt. Die Restzeit schätzt das Addon aus der
   bisher gemessenen Zeit je Bahnhof. Danach steht dort das Ergebnis:
   **Spare 31,92 €**, **Kein Split-Vorteil** oder bei Fahrten ohne Gesamtpreis den Preis
   der Teil-Tickets. Das bleibt eine Viertelstunde lang stehen, auch nach dem Neuladen.
4. Die Einzelheiten erscheinen direkt neben der Fahrt (auf breiten Bildschirmen rechts
   daneben, sonst darunter, links neben der Preisspalte): neuer Preis, Ersparnis, eine
   Zeichnung der Aufteilung und die Knöpfe zum Buchen. Ein zweiter Klick auf denselben
   Knopf, ein Klick daneben oder Esc schließt sie; eine laufende Suche geht weiter.
   Auch auf der nächsten Seite von bahn.de („Angebot wählen“) steht der Knopf unter der
   Überschrift – mit dem schon gefundenen Ergebnis, oder zum Prüfen auf Tippen. Das Fenster
   liegt dort neben dem Inhalt, damit die Preiskacheln von bahn.de frei bleiben. Den Knopf
   gibt es nur für einfache Fahrten, die vorher in der Ergebnisliste zu sehen waren.
5. Der Knopf **Gleisfuchs** unten rechts (oder das Addon-Symbol) öffnet das Fenster mit
   Einstellungen, Tagesübersicht (günstigster Preis je Tageszeit) und „Alle prüfen“.

Welche Fahrt eine Zeile zeigt, erkennt das Addon an Abfahrt, Ankunft, Zügen und Reisetag
aus den Antworten, die bahn.de selbst geladen hat – auch für „Früher“ und „Später“. Ist
das nicht eindeutig, bekommt die Zeile lieber keinen Knopf.

Das Alter steht nicht in der Adresse und lässt sich im Panel ergänzen. Die Liste holt
das Addon mit einer eigenen Anfrage; Filter wie „nur Nahverkehr“ übernimmt es nicht.

Alternativ geht es weiter mit einem Link: bei einer Verbindung **Teilen** wählen und den
Link (mit `vbid=…`) über „Stattdessen einen Link einfügen“ eintragen.

Das Addon fragt für die aussichtsreichsten Teilungsbahnhöfe beide Teilstrecken bei bahn.de
an – nacheinander und mit kurzer Pause. Vorrang haben Umsteigebahnhöfe, Grenzbahnhöfe (etwa
Salzburg, Basel, Bad Schandau, Venlo), große Knoten wie Frankfurt, Mannheim oder Hannover
und Halte mit längerem Aufenthalt.

Findet es unterwegs schon eine günstigere Aufteilung, steht sie sofort da („Spare 31,92 € ·
noch 15 Sek.“), während die Suche weiterläuft.

Jedes Ergebnis sagt, wie sicher die Aufteilung ist:

- **Kein Anschlussrisiko** (blau): An jedem Teilungsbahnhof bleibst du im selben Zug sitzen.
- **Umstieg mit getrennten Tickets** (bernstein): Verpasst du dort wegen Verspätung den
  Anschluss, bist du nicht automatisch abgesichert. Etwas Puffer einplanen.

In den Einstellungen lässt sich eine **Mindestersparnis** wählen (jede, ab 5 €, ab 10 € oder
ab 10 %). Kleinere Funde zeigt der Knopf dann als „Spart nur 3,93 €“ statt als Angebot.

Zuerst prüft das Addon nur Aufteilungen in **zwei Tickets**. **Drei und mehr Tickets** kosten
weitere Anfragen und kommen deshalb nur auf Wunsch: Unter dem Ergebnis steht dann „Auch drei
und mehr Tickets prüfen“. Was schon geholt ist, bleibt gemerkt; die Prüfung beginnt also nicht
von vorn. Bei dieser ausdrücklichen Prüfung hört die Suche nicht früher auf. Die Strecke
ist dabei ein Graph: Start, Teilungsbahnhöfe und Ziel sind Knoten, jedes Teil-Ticket ist eine
Verbindung mit seinem Preis, und die günstigste Aufteilung ist der kürzeste Weg. Weil jeder
Preis eine Anfrage kostet, fragt das Addon gezielt:

- Zuerst prüft es die Bahnhöfe, die bisher am günstigsten waren, dann Umsteige-, Grenz- und
  Knotenbahnhöfe. Ein früher guter Fund erspart bei den übrigen das zweite Ticket.
- Kostet das erste Ticket allein schon so viel wie die bisher beste Lösung, entfällt die
  Anfrage für das zweite.
- Danach wählt es immer das Teilstück, das nach den schon bekannten Preisen am meisten
  verspricht, und rechnet nach jeder Antwort neu.
- Ein Teilstück, das selbst geschenkt nichts mehr verbessern könnte, fragt es nie an.
- **Früher beenden** (Einstellung, Standard „unter 1 €“): Wäre voraussichtlich nur noch
  weniger zu holen, endet die Suche. „Nie“ sucht bis zum Schluss.
- Insgesamt bleibt es bei höchstens 10 gesuchten Teilstrecken je Fahrt, mit drei und mehr
  Tickets 14 (bei „Weitere Teilungsbahnhöfe durchsuchen“ 24 bzw. 32).

**Lernen:** Das Addon merkt sich lokal im Browser, wie teuer Teilstrecken zwischen zwei
Bahnhöfen im Verhältnis zur Fahrzeit waren (höchstens 300 Paare, 60 Tage). Das bestimmt nur,
was es zuerst fragt – nie, was es auslässt. In den Einstellungen steht, wie viele angefragte
Teilstrecken am Ende im günstigsten Ergebnis steckten.

**Andere Fahrten der Liste:** Nach einer Suche rechnet das Addon für die übrigen Fahrten mit
den schon geladenen Preisen nach – ohne Anfrage. Findet es dabei eine Ersparnis, zeigt der
Knopf „Spare mind. 31,92 €“ (weiß mit blauem Rand). Ein Klick prüft die Fahrt dann vollständig.

Das dauert meist eine halbe bis eine Minute; der Knopf zeigt die geschätzte Restzeit.

Unter dem Ergebnis steht eingeklappt **Noch mehr sparen** mit der Zahl der Tipps. Sie kosten
keine Anfrage, denn sie rechnen nur mit dem, was schon geladen ist:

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

Die Teil-Tickets stehen als Liste: Nummer, Strecke mit Zeit, Preis. Ein Klick auf eine Zeile
öffnet genau dieses Ticket auf bahn.de, danach trägt sie einen Haken. Dafür lässt das Addon bahn.de einen Link zur Fahrt erzeugen (dieselbe
Funktion wie „Teilen“). Reisende und BahnCard stellst du dort wie gewohnt ein.

**Beide Tickets öffnen** (bei drei Tickets **Alle drei Tickets öffnen**) öffnet alle
Teil-Tickets mit einem Klick in neuen Tabs direkt neben bahn.de; gekauft wird dort ganz
normal, eins nach dem anderen. Gilt eine Teilstrecke
mit dem Deutschlandticket, gibt es nur den Knopf für das andere Ticket.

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
- Das Addon spricht nur mit bahn.de. Es sendet keine Daten an andere Server; die
  Einstellungen bleiben lokal im Browser.
- Das Addon kommt mit wenigen Anfragen aus: Je Strecke holt es mit einer einzigen Anfrage
  alle Züge des Tages. Die erste geprüfte Fahrt braucht höchstens
  10 Teilstrecken (meist je eine Anfrage), oft weniger; weitere Fahrten über dieselben Bahnhöfe
  meist keine.
- Die Züge eines Tages auf einer Teilstrecke merkt es sich eine Stunde, fertige Ergebnisse eine
  Viertelstunde – auch über das Neuladen der Seite und über andere bahn.de-Tabs hinweg. Ein
  gemerkter Preis kann also bis zu einer Stunde alt sein; den aktuellen zeigt bahn.de beim Buchen.
- Was bahn.de selbst gerade geladen hat (Ergebnisliste, „Unsere Bestpreise anzeigen“), liest
  das Addon mit und fragt es nicht noch einmal an. Es liest dabei nur die Antworten der Seite
  mit; Anfragen der Seite werden weder verändert noch verzögert. Lehnt bahn.de gerade ab,
  zeigt das Addon notfalls die Fahrten, die die Seite schon hat.
- Eigene Obergrenze: höchstens 40 Anfragen in 10 Minuten, über alle bahn.de-Tabs. Ist sie
  erreicht, sagt das Addon, ab wann es weitergeht, statt bahn.de in eine Sperre zu treiben.
  Auch „Alle prüfen“ hält sich daran.
- Anschlussrisiko als Zahl: Wechseln an einem Umstieg Ticket und Zug, schätzt das Addon aus
  Umstiegszeit und typischer Verspätung des ankommenden Zuges, wie oft der Anschluss klappt
  („klappt in etwa 8 von 10 Fällen“). Gibt es eine deutlich sicherere Aufteilung, die fast so
  viel spart, steht sie direkt darunter. Eine Schätzung, keine Vorhersage für den Reisetag.
- Mit Deutschlandticket prüft die Suche zuerst den Umstieg zwischen Nah- und Fernverkehr.
  Die abgedeckte Seite kostet dabei weder Geld noch eine Anfrage.
- „Alle prüfen“ beginnt mit den Fahrten, für die aus schon geladenen Preisen die größte
  Ersparnis feststeht.
- Nach einer Ablehnung verdoppelt sich der Abstand zwischen Anfragen (höchstens auf das
  Vierfache) und halbiert sich erst nach 20 erfolgreichen Anfragen wieder. Der eingestellte
  Abstand ist die Untergrenze.
- Die Seite geht vor: Lädt bahn.de gerade selbst etwas (weil man sucht, blättert oder
  bucht), wartet das Addon, bis das fertig ist, und hält danach denselben Abstand ein.
  Dafür meldet die Brücke im Seitenkontext nur „läuft“ und „fertig“ – keine Adresse, keinen Inhalt.
- Hat bahn.de technische Probleme (Fehler 5xx oder keine Antwort), fragt das Addon nach drei
  Fehlschlägen in Folge zwei Minuten lang gar nicht und macht danach von selbst weiter.
- Ohne Internetverbindung geht keine Anfrage raus. Im Hintergrund-Tab fragt das Addon nichts
  von selbst an: Weitermachen nach einer Pause und „Alle prüfen“ warten, bis man wieder hinschaut.
- „Teilen“-Links für denselben Abschnitt holt das Addon nur einmal.
- Die Anfragen gehen nacheinander mit festem Abstand raus, über alle bahn.de-Tabs hinweg (der
  Abstand richtet sich nach der letzten Anfrage in irgendeinem Tab). Standard sind 3 Sekunden; in den Einstellungen geht
  auch 1,5 oder 5 Sekunden. Größer heißt langsamer, aber seltener abgelehnt.
- Schutzpause (Standard: an): Lehnt bahn.de eine Anfrage ab und sagt dabei, wie lange zu
  warten ist (Angabe „Retry-After“), wartet das Addon genau so lange. Sonst wartet es 5 Minuten.
  Lehnt bahn.de danach immer noch ab, verdoppelt sich die Wartezeit (10, 20, höchstens 40
  Minuten); eine erfolgreiche Anfrage setzt sie zurück. Im Panel steht die Restzeit, mit
  „Jetzt versuchen“ lässt sie sich einmal überspringen.
- Nach einer Pause geht es von selbst weiter: Wird eine Suche wegen Schutzpause, Ablehnung
  oder Obergrenze angehalten, zeigt der Knopf an der Fahrt kurz „Weiter um 17:29“ (ein
  Zwischenfund steht im Fenster), und das Ergebnis erscheint ohne weiteren Klick. Schon geholte Preise
  bleiben gemerkt, die Suche fängt also nicht von vorn an. Bei der Obergrenze geht es erst
  weiter, wenn wieder Platz für eine kurze Suche ist. „Nicht automatisch weitermachen“ hält
  sie an; nach drei Ablehnungen hintereinander hört das Addon von selbst auf.
- Klickt man während einer Pause auf eine andere Fahrt, wird diese vorgemerkt (die zuletzt
  angeklickte gilt) – man muss nicht warten und später wiederkommen.
- Sperrt bahn.de den ganzen Browser (Seite „Fehler beim Zugriff“), stellt auch das Addon
  seine Anfragen eine Weile ein – auch wenn eine Anfrage dorthin umgeleitet wird.
- Die Schutzpause lässt sich in den Einstellungen ausschalten – auf eigene Verantwortung,
  denn jeder Versuch während einer Sperre kann sie verlängern.
- Das Addon verschleiert nichts und umgeht keinen Schutz von bahn.de.

## Aufbau

| Datei | Zweck |
| --- | --- |
| `split-ticket-addon/manifest.json` | Addon-Beschreibung (Manifest V3) |
| `split-ticket-addon/src/core.js` | Rechenlogik: Teilungspunkte, Zugabgleich, Preise, Deutschlandticket |
| `split-ticket-addon/src/content.js` | Oberfläche und Anfragen auf bahn.de |
| `split-ticket-addon/src/page-bridge.js` | Liest im Seitenkontext die Suchantworten von bahn.de mit |
| `split-ticket-addon/src/background.js` | Klick auf das Addon-Symbol |
| `test/core.test.js` | Tests der Rechenlogik mit einer aufgezeichneten bahn.de-Antwort |
| `test/vorschau.html` | Oberfläche mit erfundenen Daten, ohne bahn.de |
| `test/search-bench.js` | Vergleichsmessung der Suche: Anfragen und Treffer über viele erfundene Preisgefüge |

Tests starten:

```powershell
node --test test/core.test.js
```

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
