"""Pure scheduling rules for overnight native runtime refresh."""
import datetime
import json
import os

DEFAULTS = {"enabled": True, "window_start": "01:00", "window_end": "05:00", "tz": "Europe/London", "idle_minutes": 180, "confirm_minutes": 15, "always": False, "installed_override": {}, "only_agents": []}   # installed_override and only_agents: a recorded test only (a newer version to act as installed, and the only seats it may touch)



def load_settings(path):
    """The settings file (one place per machine: <state>/overnight.json). A missing or damaged file means the defaults."""
    out = dict(DEFAULTS)
    try:
        with open(path) as f:
            data = json.load(f)
        if isinstance(data, dict):
            out.update({k: v for k, v in data.items() if k in DEFAULTS})
    except (OSError, ValueError):
        pass
    return out


def _zone(name):
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo(name)
    except Exception:
        return datetime.timezone.utc


def _hm(text):
    h, m = str(text).split(":")
    return int(h) * 60 + int(m)


def local(now_ms, settings):
    return datetime.datetime.fromtimestamp(now_ms / 1000, _zone(settings["tz"]))


def in_window(now_ms, settings):
    """True inside the night window (it may cross midnight). `always` is for a test."""
    if settings.get("always"):
        return True
    t = local(now_ms, settings)
    cur, a, b = t.hour * 60 + t.minute, _hm(settings["window_start"]), _hm(settings["window_end"])
    return a <= cur < b if a < b else (cur >= a or cur < b)


def seconds_until_window(now_ms, settings):
    """How long until the window next opens (0 when it is open)."""
    if in_window(now_ms, settings):
        return 0.0
    t = local(now_ms, settings)
    start = _hm(settings["window_start"])
    opens = t.replace(hour=start // 60, minute=start % 60, second=0, microsecond=0)
    if opens <= t:
        opens += datetime.timedelta(days=1)
    return max(1.0, (opens - t).total_seconds())


def night_of(now_ms, settings):
    """The night a moment belongs to (the date the window opened), so a seat is asked once a night."""
    t = local(now_ms, settings)
    if settings.get("always"):
        return t.strftime("%Y-%m-%d")
    if t.hour * 60 + t.minute < _hm(settings["window_end"]) and _hm(settings["window_start"]) > _hm(settings["window_end"]):
        t -= datetime.timedelta(days=1)
    return t.strftime("%Y-%m-%d")


# ---- test hooks: one file per test, never a shared one (15 Nov: two live tests clobbered one settings file and a test's seats were silently dropped) ----------
HOOK_KEYS = ("always", "idle_minutes", "confirm_minutes", "window_start", "window_end", "tz", "installed_override")


def hooks_dir(settings_path):
    return os.path.join(os.path.dirname(settings_path), "overnight.d")


def create_hook(settings_path, hook_id, agents, **settings):
    """Create a test hook, atomically, in its own file named for the test. It names the seats it may touch and says what to pretend for THEM only (a newer installed version, an open
    window, a short idle time). Refused with a plain message when a hook with that id exists or when any of those seats is already named by another hook."""
    import re
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,60}", str(hook_id)) or not agents:
        raise ValueError("a test hook needs an id (letters, digits, dot, dash, underscore) and the names of the throwaway seats it may touch")
    d = hooks_dir(settings_path)
    os.makedirs(d, exist_ok=True)
    taken = {a: h for h, hk in list_hooks(settings_path).items() for a in hk.get("only_agents", [])}
    clash = sorted(a for a in agents if a in taken)
    if clash:
        raise ValueError(f"{', '.join(clash)} is already named by the test hook {taken[clash[0]]}: wait for that test to finish")
    body = dict({k: v for k, v in settings.items() if k in HOOK_KEYS}, only_agents=list(agents))
    path = os.path.join(d, f"{hook_id}.json")
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)      # atomic: a second test with the same id is refused, never overwritten
    except FileExistsError:
        raise ValueError(f"the test hook {hook_id} already exists: another test is using that id")
    with os.fdopen(fd, "w") as f:
        json.dump(body, f)
    return path


def remove_hook(settings_path, hook_id):
    """Remove only the named hook: another test's hook is never touched."""
    try:
        os.remove(os.path.join(hooks_dir(settings_path), f"{hook_id}.json"))
    except FileNotFoundError:
        pass


def list_hooks(settings_path):
    out = {}
    d = hooks_dir(settings_path)
    try:
        names = sorted(os.listdir(d))
    except OSError:
        return out
    for n in names:
        if n.endswith(".json"):
            try:
                with open(os.path.join(d, n)) as f:
                    data = json.load(f)
                if isinstance(data, dict):
                    out[n[:-5]] = data
            except (OSError, ValueError):
                pass
    return out


def settings_for(settings_path, agent):
    """The settings that apply to ONE seat: the machine's own settings, and over them the settings of the test hook that names this seat. A hook never changes anything for a seat it does
    not name, so a test cannot reach a real seat, and two tests cannot overwrite each other. A seat named by two hooks gets neither (the clash is a test mistake, not an order to act)."""
    st = load_settings(settings_path)
    st["only_agents"] = list(st.get("only_agents") or [])
    named = [(h, hk) for h, hk in list_hooks(settings_path).items() if agent in (hk.get("only_agents") or [])]
    st["hook"] = None
    if len(named) == 1:
        h, hk = named[0]
        st.update({k: v for k, v in hk.items() if k in HOOK_KEYS})
        st["only_agents"] = [agent]
        st["hook"] = h
    elif len(named) > 1:
        st["hook"] = "clash"
        st["only_agents"] = ["\0nobody"]                                     # a clash: this seat is not acted on at all
    elif list_hooks(settings_path):
        # hooks exist but none names this seat: the machine's own settings apply, minus any test-only keys that could be in the shared file
        st["only_agents"] = st["only_agents"] or []
    return st
