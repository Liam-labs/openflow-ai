"""What the walled trip PA may see of the saved booking records, and what the manager keeps back from it. Pure rules: no files, network or logging.

The PA gets a booking letter, a status, an airline name and flight facts, each checked for form. The booking reference and surname stay in the manager's memory
under the letter. The PA types the stand-ins "reference A" and "surname A", and the airline window puts the real value into the matching field only. No text read
from an email reaches the PA, and no reason given here holds any."""
from __future__ import annotations

import datetime
import re

AIRLINE = "easyJet"
MAX_HELD = 1                          # one held-back record is allowed for this check-page run only. Review before any payment step
STAND_IN = re.compile(r"\s*(reference|surname)[ ]+([A-Z])\s*", re.IGNORECASE)
_REFERENCE = re.compile(r"[A-Z0-9]{5,10}")
_TIME = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-2][0-9]:[0-5][0-9])(:[0-5][0-9](\.[0-9]+)?)?(Z|[+-][0-2][0-9]:?[0-5][0-9])?")
_AIRPORT = re.compile(r"[A-Z]{3}")
_FLIGHT = re.compile(r"(EZY|EJU|EZS|U2|EC|DS)[ ]?([0-9]{1,4})")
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


def _dates_of(record):
    flights = record.get("flights") if isinstance(record.get("flights"), list) else []
    return {_text(f.get("startLocal"))[:10] for f in flights if isinstance(f, dict)}


def _is_airline(record):
    names = [record.get("company")] + [f.get("carrier") for f in (record.get("flights") or []) if isinstance(f, dict)]
    return any("easyjet" in re.sub(r"[^a-z]", "", _text(n).lower()) for n in names)


def _surname(records):
    """The last word of the longest passenger name among a booking's records, when that name is two or more plain words for one person."""
    names = [" ".join(_text(r.get("passenger")).split()) for r in records]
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
    if first == last:
        raise Stop("the job needs two different flight dates")
    groups = {}
    for r in records:
        reference = _text(r.get("reference")).upper()
        if reference:
            groups.setdefault(reference, []).append(r)
    chosen = []
    for day in sorted({first, last}):
        on_day = [r for r in records if day in _dates_of(r)]
        if not any(_text(r.get("bookingStatus")).lower() == "confirmed" for r in on_day):
            raise Stop(f"there is no passed, confirmed record for {day}")
        references = {_text(r.get("reference")).upper() for r in on_day}
        if len(references) != 1 or "" in references:
            raise Stop(f"the records for {day} do not share one booking reference")
        chosen.append(references.pop())
    if chosen[0] == chosen[1]:
        raise Stop("the two dates have the same booking reference: this job expects two bookings")
    bookings = []
    for reference in chosen:
        group = groups[reference]
        if not _REFERENCE.fullmatch(reference):
            raise Stop("a booking reference is not in the expected form")
        if any(_text(r.get("bookingStatus")).lower() in ("cancelled", "changed") for r in group):
            raise Stop("a record for one of the bookings says it was cancelled or changed")
        if not all(_is_airline(r) for r in group):
            raise Stop(f"a record is not clearly an {AIRLINE} booking")
        versions = []
        for r in group:
            raw = r.get("flights") if isinstance(r.get("flights"), list) else []
            flights = [_flight(f) for f in raw]
            if not flights or None in flights:
                raise Stop("a record has a flight detail that is missing or not in the expected form")
            versions.append(sorted(flights, key=lambda f: (f["date"], f["depart"], f["flight_number"])))
        if any(v != versions[0] for v in versions[1:]):
            raise Stop("the records of one booking disagree about its flights")
        bookings.append((versions[0], reference, _surname(group), len(group)))
    if len({surname.casefold() for _, _, surname, _ in bookings}) != 1:
        raise Stop("the bookings do not give the same surname")
    bookings.sort(key=lambda b: (b[0][0]["date"], b[0][0]["depart"]))
    view, secrets, used = [], {}, 0
    for letter, (flights, reference, surname, count) in zip("AB", bookings):
        secrets[("reference", letter)], secrets[("surname", letter)] = reference, surname
        used += count
        view.append({"booking": letter, "status": "confirmed", "airline": AIRLINE, "flights": flights,
                     "type_reference_as": f"reference {letter}", "type_surname_as": f"surname {letter}"})
    return ({"bookings": view, "records_held_back": held, "records_not_used": held + len(records) - used,
             "note": "Baggage is not here: read it on the airline's page. Type the stand-ins into the Find booking form only. The real values are not shown to you."},
            secrets)
