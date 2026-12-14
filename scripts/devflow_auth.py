"""Authorization for DevFlow API calls made by agent-side code (wrappers, helpers, hooks). Task 82b8d491, 30 Oct 2026.

DevFlow trusts a caller "on this machine" only when it is the Linux user DevFlow runs as. Server agents run as their own user
(devflow-agent), so every call they make needs their agent token. scripts/devflow-agent-launch marks those agents with
DEVFLOW_API_AUTH=bearer. Other agents keep calling without a token as before: they are trusted as this machine or as a tailnet peer, and
a token on every heartbeat and poll would cost a locked write of the token store per request.
"""
import os
import urllib.request


def auth_headers(env=None):
    """{"Authorization": "Bearer ..."} when this agent must send its token (DEVFLOW_API_AUTH=bearer or DEVFLOW_REQUIRE_TOKEN=1), else {}."""
    env = os.environ if env is None else env
    require = str(env.get("DEVFLOW_REQUIRE_TOKEN") or "").strip().lower() in ("1", "true", "yes")
    if env.get("DEVFLOW_API_AUTH") != "bearer" and not require:
        return {}
    token = (env.get("DEVFLOW_API_TOKEN") or env.get("DEVFLOW_FULL_ACCESS_TOKEN") or "").strip()
    if token:
        return {"Authorization": "Bearer " + token}
    return agentd_token_headers(env=env)


def request(url, data=None, headers=None, method=None, env=None):
    """urllib.request.Request with the agent's Authorization added (a header the caller already set wins)."""
    merged = dict(auth_headers(env))
    merged.update(headers or {})
    return urllib.request.Request(url, data=data, headers=merged, method=method)


def read_api_token(env=None, home=None):
    """Return the DevFlow API bearer token from env or the owner-only agentd token file, never ~/.secrets."""
    env = os.environ if env is None else env
    token = (env.get("DEVFLOW_API_TOKEN") or env.get("DEVFLOW_FULL_ACCESS_TOKEN") or "").strip()
    if token:
        return token
    path = env.get("AGENTD_DEVFLOW_TOKEN_FILE") or os.path.join(home or os.path.expanduser("~"), ".config", "devflow", "agentd-api-token")
    try:
        st = os.stat(path)
        if st.st_uid != os.getuid() or st.st_mode & 0o077:
            return ""
        with open(path, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def agentd_token_headers(env=None, home=None):
    """Authorization for the calls the SESSION MANAGER makes to /api/agent (a seat's cross-channel reply). The manager is infrastructure: it reads the token
    from an owner-only FILE (AGENTD_DEVFLOW_TOKEN_FILE, default ~/.config/devflow/agentd-api-token) and never from its environment, because the manager's
    environment reaches every seat through the terminal server. A file that anyone else can read or write is refused, so a loose permission cannot leak it."""
    env = os.environ if env is None else env
    path = env.get("AGENTD_DEVFLOW_TOKEN_FILE") or os.path.join(home or os.path.expanduser("~"), ".config", "devflow", "agentd-api-token")
    try:
        st = os.stat(path)
        if st.st_uid != os.getuid() or st.st_mode & 0o077:
            return {}
        with open(path) as f:
            token = f.read().strip()
    except OSError:
        return {}
    return {"Authorization": "Bearer " + token} if token else {}
