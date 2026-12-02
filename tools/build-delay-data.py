"""Erzeugt split-ticket-addon/src/delay-data.js: typische Verspätung je Fernzug.

Quelle: offene Daten der Deutschen Bahn, aufbereitet im Datensatz
piebro/deutsche-bahn-data (https://huggingface.co/datasets/piebro/deutsche-bahn-data,
CC BY 4.0). Die Monatsdateien "monthly_processed_data/data-JJJJ-MM.parquet" vorher
herunterladen und dann aufrufen, z. B.:

    python tools/build-delay-data.py ordner/data-2026-08.parquet ordner/data-2026-09.parquet ...

Je Zug (Zugtyp + Zugnummer, z. B. "ICE1005") entstehen zwei Zahlen:
  - durchschnittliche Verspätung in Minuten über alle Halte des Zuges
  - Anteil der Halte mit weniger als 6 Minuten Verspätung (so zählt auch die Bahn "pünktlich")
Verfrühungen zählen als 0, einzelne Extremwerte werden bei 180 Minuten gekappt, ausgefallene
Halte bleiben außen vor. Züge mit zu wenigen Messungen fehlen in der Tabelle.

Regionalzüge sind nicht enthalten: Ihre Liniennamen (RE 1, S 3) gibt es in vielen Regionen
mehrfach, ein gemeinsamer Durchschnitt wäre irreführend.
"""

import json
import pathlib
import re
import sys

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

LONG_DISTANCE = ["ICE", "IC", "EC", "ECE", "RJ", "RJX", "NJ", "EN", "TGV", "FLX"]
MIN_STOPS = 40  # weniger Messungen ergeben keinen belastbaren Durchschnitt
MAX_DELAY = 180
ON_TIME_BELOW = 6
OUTPUT = pathlib.Path(__file__).resolve().parent.parent / "split-ticket-addon" / "src" / "delay-data.js"


def load(path):
    table = pq.read_table(
        path,
        columns=["train_type", "train_number", "delay_in_min", "arrival_is_canceled"],
        filters=[("train_type", "in", LONG_DISTANCE)],
    )
    table = table.filter(pc.invert(pc.fill_null(table["arrival_is_canceled"], False)))
    table = table.filter(pc.is_valid(table["delay_in_min"]))
    delay = pc.min_element_wise(pc.max_element_wise(table["delay_in_min"], 0), MAX_DELAY)
    return pa.table(
        {
            "key": pc.binary_join_element_wise(table["train_type"], table["train_number"], ""),
            "delay": delay,
            "on_time": pc.cast(pc.less(delay, ON_TIME_BELOW), pa.int32()),
        }
    )


def main(paths):
    if not paths:
        sys.exit(__doc__)

    months = sorted(re.search(r"(\d{4}-\d{2})", pathlib.Path(p).name).group(1) for p in paths)
    stops = pa.concat_tables(load(path) for path in paths)
    grouped = stops.group_by("key").aggregate(
        [("delay", "mean"), ("delay", "count"), ("on_time", "mean")]
    )

    trains = {}
    for row in grouped.to_pylist():
        if row["delay_count"] < MIN_STOPS or not re.fullmatch(r"[A-Z]+\d+", row["key"] or ""):
            continue
        trains[row["key"]] = [round(row["delay_mean"]), round(row["on_time_mean"] * 100)]

    data = {
        "source": "piebro/deutsche-bahn-data (CC BY 4.0), Daten der Deutschen Bahn",
        "from": months[0],
        "until": months[-1],
        "months": len(months),
        "trains": dict(sorted(trains.items())),
    }
    OUTPUT.write_text(
        "// SPDX-License-Identifier: CC-BY-4.0\n"
        "// Erzeugt von tools/build-delay-data.py – nicht von Hand ändern.\n"
        "// Typische Verspätung je Fernzug: [Durchschnitt in Minuten, pünktliche Halte in %].\n"
        "// Quelle: offene Daten der Deutschen Bahn, Datensatz piebro/deutsche-bahn-data.\n"
        f"globalThis.SplitDelayData = {json.dumps(data, ensure_ascii=False, separators=(',', ':'))};\n",
        encoding="utf-8",
    )
    print(f"{len(trains)} Züge aus {stops.num_rows} Halten, Monate {months[0]} bis {months[-1]}")
    print(f"geschrieben: {OUTPUT} ({OUTPUT.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main(sys.argv[1:])
