"""What the walled trip PA may see of the saved booking records, and what the manager keeps back from it. Pure rules: no files, network or logging.

The PA gets a booking letter, a status, an airline name and flight facts, each checked for form. The booking reference and surname stay in the manager's memory
under the letter. The PA types the stand-ins "reference A" and "surname A", and the airline window puts the real value into the matching field only. No text read
from an email reaches the PA, and no reason given here holds any."""
from __future__ import annotations

import datetime
import re

# What each airline is called, the word its mails use for it (letters only), and its flight-number prefixes. The key is what `airline_window` open takes.
AIRLINES = {
    "easyjet": ("easyJet", "easyjet", ("EZY", "EJU", "EZS", "U2", "EC", "DS")),
    "wizzair": ("Wizz Air", "wizzair", ("W6", "W9", "W4", "5W")),
}
MAX_HELD = 1                          # one held-back record is allowed for this check-page run only. Review before any payment step
STAND_IN = re.compile(r"\s*(reference|surname)[ ]+([A-Z])\s*", re.IGNORECASE)
_REFERENCE = re.compile(r"[A-Z0-9]{5,10}")
_TIME = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-2][0-9]:[0-5][0-9])(:[0-5][0-9](\.[0-9]+)?)?(Z|[+-][0-2][0-9]:?[0-5][0-9])?")
_AIRPORT = re.compile(r"[A-Z]{3}")
_FLIGHT = re.compile("(" + "|".join(p for _, _, prefixes in AIRLINES.values() for p in prefixes) + ")[ ]?([0-9]{1,4})")
_NAME_WORD = re.compile(r"[^\W\d_](?:[^\W\d_]|['’.-])*")


class Stop(Exception):
    """Why the run must not go on. The text is fixed wording: it never carries a value from a record."""


def stand_in(text):
    """("reference" | "surname", letter) when `text` is a stand-in and nothing else, otherwise None."""
    m = STAND_IN.fullmatch(text) if isinstance(text, str) else None
    return (m.group(1).lower(), m.group(2).upper()) if m else None


def _text(value):
    return value.strip() if isinstance(value, str) else ""


def _flight(raw):
    """One flight with every value in its expected form, or None."""
    if not isinstance(raw, dict):
        return None
    start, end = _TIME.fullmatch(_text(raw.get("startLocal"))), _TIME.fullmatch(_text(raw.get("endLocal")))
    origin, dest = _text(raw.get("from")).upper(), _text(raw.get("to")).upper()
    number = _FLIGHT.fullmatch(_text(raw.get("flightNumber")).upper())
    if not (start and end and number and _AIRPORT.fullmatch(origin) and _AIRPORT.fullmatch(dest)):
        return None
    try:
        for part in (start, end):
            datetime.datetime.strptime(f"{part.group(1)} {part.group(2)}", "%Y-%m-%d %H:%M")
    except ValueError:
        return None
    return {"date": start.group(1), "depart": start.group(2), "arrive": f"{end.group(1)} {end.group(2)}", "from": origin, "to": dest,
            "flight_number": number.group(1) + number.group(2)}


def _agrees(raw, flights):
    """Whether an incomplete flight says nothing that differs from one of the complete `flights`. A value that is given but not in its expected form does not agree."""
    if not isinstance(raw, dict):
        return False
    facts = {}
    for key, names in (("startLocal", ("date", "depart")), ("endLocal", ("arrive",))):
        if _text(raw.get(key)):
            m = _TIME.fullmatch(_text(raw.get(key)))
            if not m:
                return False
            facts.update(zip(names, (m.group(1), m.group(2)) if len(names) == 2 else (f"{m.group(1)} {m.group(2)}",)))
    for key in ("from", "to"):
        if _text(raw.get(key)):
            facts[key] = _text(raw.get(key)).upper()
    if _text(raw.get("flightNumber")):
        number = _FLIGHT.fullmatch(_text(raw.get("flightNumber")).upper())
        if not number:
            return False
        facts["flight_number"] = number.group(1) + number.group(2)
    return any(all(f[k] == v for k, v in facts.items()) for f in flights)


def _dates_of(record):
    flights = record.get("flights") if isinstance(record.get("flights"), list) else []
    return {_text(f.get("startLocal"))[:10] for f in flights if isinstance(f, dict)}


def _airline_of(record):
    """The one known airline a record names, or None."""
    names = [record.get("company")] + [f.get("carrier") for f in (record.get("flights") or []) if isinstance(f, dict)]
    words = [re.sub(r"[^a-z]", "", _text(n).lower()) for n in names]
    found = [key for key, (_, word, _) in AIRLINES.items() if any(word in w for w in words)]
    return found[0] if len(found) == 1 else None


def _is_order_notice(record):
    """A mail about the payment or order: not confirmed, and under a number no booking reference looks like (Wizz Air's order number, 12 Dec 2026)."""
    reference = _text(record.get("reference")).upper()
    return bool(reference) and not _REFERENCE.fullmatch(reference) and _text(record.get("bookingStatus")).lower() == "pending"


def _surname(records):
    """The last word of the longest passenger name among a booking's records, when that name is two or more plain words for one person."""
    names = []
    for r in records:
        listed = [" ".join(n.split()) for n in _text(r.get("passenger")).split(",")]       # some mails list every passenger: "Ann Lee, Bo Lee"
        if len(listed) > 1 and any(" " not in n for n in listed):                          # "Lee, Ann" is one person, surname first: not a list
            raise Stop("a booking does not give one passenger name of at least two plain words")
        if len(listed) > 1 and len({n.split(" ")[-1].casefold() for n in listed}) != 1:
            raise Stop("the passengers of one booking do not share one surname")
        names += listed
    words = max((n.split(" ") for n in names), key=lambda w: (len(w), len(" ".join(w))))
    if len(words) < 2 or not all(_NAME_WORD.fullmatch(w) for w in words) or any(w.casefold() == "and" for w in words) or len(words[-1].strip(".'-’")) < 2:
        raise Stop("a booking does not give one passenger name of at least two plain words")
    return words[-1]


def prepare(answer, first, last):
    """(what the PA is told, {(kind, letter): real value}) for one lookup answer about the dates `first` and `last`. Raises Stop when the run must not go on."""
    if not isinstance(answer, dict):
        raise Stop("the lookup answer could not be read")
    held = answer.get("withheld")
    if type(held) is not int or held < 0:
        raise Stop("the lookup did not say how many records were held back")
    if held > MAX_HELD:
        raise Stop("two or more records were held back")
    if answer.get("onlyPassed") is not True:
        raise Stop("the lookup did not say that only passed mail was released")
    if answer.get("truncated") is not False:
        raise Stop("the lookup answer was cut short")
    records = answer.get("records")
    if not isinstance(records, list) or not all(isinstance(r, dict) for r in records):
        raise Stop("the lookup answer could not be read")
    groups = {}
    for r in records:
        reference = _text(r.get("reference")).upper()
        if reference:
            groups.setdefault(reference, []).append(r)
    chosen = []
    for day in sorted({first, last}):
        on_day = [r for r in records if day in _dates_of(r) and not _is_order_notice(r)]
        if not any(_text(r.get("bookingStatus")).lower() == "confirmed" for r in on_day):
            raise Stop(f"there is no passed, confirmed record for {day}")
        references = {_text(r.get("reference")).upper() for r in on_day}
        if len(references) != 1 or "" in references:
            raise Stop(f"the records for {day} do not share one booking reference")
        chosen.append(references.pop())
    if len(chosen) == 2 and chosen[0] == chosen[1]:
        raise Stop("the two dates have the same booking reference: this job expects two bookings")
    bookings, airlines = [], set()
    for reference in chosen:
        group = groups[reference]
        if not _REFERENCE.fullmatch(reference):
            raise Stop("a booking reference is not in the expected form")
        if any(_text(r.get("bookingStatus")).lower() in ("cancelled", "changed") for r in group):
            raise Stop("a record for one of the bookings says it was cancelled or changed")
        named = {_airline_of(r) for r in group}
        if len(named) != 1 or None in named:
            raise Stop("a record is not clearly a booking with one airline this job can open: " + ", ".join(label for label, _, _ in AIRLINES.values()))
        airline = named.pop()
        airlines.add(airline)
        versions, incomplete, used_records = [], [], []
        for r in group:
            raw = r.get("flights") if isinstance(r.get("flights"), list) else []
            flights = [_flight(f) for f in raw]
            if not flights or None in flights:
                incomplete.append(raw)
                continue
            used_records.append(r)
            versions.append(sorted(flights, key=lambda f: (f["date"], f["depart"], f["flight_number"])))
        if any(v != versions[0] for v in versions[1:]):
            raise Stop("the records of one booking disagree about its flights")
        # The airline's reminder mails before a flight leave out the flight number, or every flight detail (12 Dec 2026). Such a record is left out only beside
        # a complete, confirmed one, and only when nothing it does say differs.
        if incomplete and not any(_text(r.get("bookingStatus")).lower() == "confirmed" for r in used_records):
            raise Stop("a record has a flight detail that is missing or not in the expected form")
        if not all(_agrees(f, versions[0]) for raw in incomplete for f in raw):
            raise Stop("an incomplete record of one booking does not agree with its complete record")
        if any(not f["flight_number"].startswith(AIRLINES[airline][2]) for f in versions[0]):
            raise Stop("a flight number does not belong to the booking's airline")
        # An order notice about the same day is left out, but only when nothing in it differs from the booking it stands beside.
        for r in records:
            if _is_order_notice(r) and _dates_of(r) & {f["date"] for f in versions[0]} and not all(_agrees(f, versions[0]) for f in r["flights"]):
                raise Stop("an order notice for the same day does not agree with the booking")
        bookings.append((versions[0], reference, _surname(used_records), len(used_records)))
    if len(airlines) != 1:
        raise Stop("the bookings are with different airlines: do each as its own job")
    airline = airlines.pop()
    if len({surname.casefold() for _, _, surname, _ in bookings}) != 1:
        raise Stop("the bookings do not give the same surname")
    bookings.sort(key=lambda b: (b[0][0]["date"], b[0][0]["depart"]))
    view, secrets, used = [], {}, 0
    for letter, (flights, reference, surname, count) in zip("AB", bookings):
        secrets[("reference", letter)], secrets[("surname", letter)] = reference, surname
        used += count
        view.append({"booking": letter, "status": "confirmed", "airline": AIRLINES[airline][0], "open_with_airline": airline, "flights": flights,
                     "type_reference_as": f"reference {letter}", "type_surname_as": f"surname {letter}"})
    return ({"bookings": view, "records_held_back": held, "records_not_used": held + len(records) - used,
             "note": "Baggage is not here: read it on the airline's page. Type the stand-ins into the Find booking form only. The real values are not shown to you."},
            secrets)
