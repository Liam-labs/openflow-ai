"""The session manager's door to the one model lookup (Runtime and Model Manager, T2).

`model.select` is read-only and holds NO selection logic. It turns the asker's selector into a query and forwards it to DevFlow's
`GET /api/models/select`, which answers from the live registry with the one implementation (lib/model-select.ts). Two implementations of a
choice drift apart (the retired-model lookups did in M1/M2), so this file only translates and relays.
"""
import json
import os
import urllib.error
import urllib.request
from urllib.parse import quote

from .dfbridge import devflow_auth

KEYS = ("provider", "runtime", "pick", "effort", "input", "output", "minContext", "maxPriceOutPer1m", "to", "maxDrop", "exclude")
STRING_KEYS = ("runtime", "effort", "input", "output", "minContext", "maxPriceOutPer1m", "to", "maxDrop", "exclude")     # the order the one-line form lists them in (lib/model-select.ts)


class SelectRefused(Exception):
    """The selector could not be read, or DevFlow could not answer. The message is plain English for the asker."""


def _value(v):
    return ",".join(str(x) for x in v) if isinstance(v, (list, tuple)) else str(v)


def selector_string(sel):
    """`anthropic:cheapest?effort=medium&input=text,image`: the same one-line form DevFlow reads (selectorToString)."""
    if isinstance(sel, str):
        return sel
    q = [f"{k}={_value(sel[k])}" for k in STRING_KEYS if sel.get(k) not in (None, "", [])]
    q += ["fallback=" + quote(selector_string(f), safe="") for f in sel.get("fallback") or []]
    return (f"{sel['provider']}:" if sel.get("provider") else "") + str(sel.get("pick", "")) + ("?" + "&".join(q) if q else "")


def selector_query(sel, save=None):
    """The query string for GET /api/models/select. A string selector goes as `selector=`, an object as separate parameters.
    `save` is the asking app's stable name: DevFlow keeps the selector and its last answer and reports a later move."""
    tail = ("&save=" + quote(str(save), safe="")) if save else ""
    if isinstance(sel, str):
        return "selector=" + quote(sel, safe="") + tail
    if not isinstance(sel, dict):
        raise SelectRefused("the selector must be a string like anthropic:cheapest?effort=medium, or an object")
    pairs = [f"{k}={quote(_value(sel[k]), safe='')}" for k in KEYS if sel.get(k) not in (None, "", [])]
    pairs += ["fallback=" + quote(selector_string(f), safe="") for f in sel.get("fallback") or []]
    return "&".join(pairs) + tail


def fetch(query, base=None, timeout=15):
    """GET the lookup. A model found (200) and 'nothing matches' (404, with its reason) are both answers and are returned as DevFlow gave them."""
    base = (base or os.environ.get("DEVFLOW_URL") or "http://localhost:3000").rstrip("/")
    req = urllib.request.Request(base + "/api/models/select?" + query, headers=devflow_auth.agentd_token_headers(), method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        try:
            body = json.load(e)
        except ValueError:
            body = {}
        if e.code == 404 and body.get("ok") is False:
            return body
        if e.code == 400:
            raise SelectRefused(body.get("error") or "DevFlow could not read that selector")
        raise SelectRefused(f"DevFlow answered {e.code} to the model lookup")
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise SelectRefused(f"DevFlow could not be reached for the model lookup ({type(e).__name__})")
