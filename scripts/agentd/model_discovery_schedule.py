"""Session Manager's four-hour discovery timer. One shared API deadline survives restarts.

Models can ship independently of CLI versions, and the runtimes have no common
release push event. This periodic model-list check is explicitly requested by
the owner; it does not change the runtime installer's event-based update policy.
"""
import asyncio
import json
import os
import sys
import time
import urllib.request

from .dfbridge import devflow_auth


class ModelDiscoverySchedule:
    def __init__(self, request=None, now=time.time, version_check=None):
        self.request = request or self._request
        self.now = now
        self.task = None
        self.version_check = version_check       # the runtime updater: its check runs on this same tick, once per four hours per machine

    @staticmethod
    def _request(trigger=None):
        base = (os.environ.get("DEVFLOW_URL") or "http://localhost:3000").rstrip("/")
        body = None if trigger is None else json.dumps({"trigger": trigger}).encode()
        req = urllib.request.Request(base + "/api/models/discover", data=body,
            headers={"Content-Type": "application/json", **devflow_auth.agentd_token_headers()},
            method="GET" if body is None else "POST")
        with urllib.request.urlopen(req, timeout=15 if body is None else 270) as response:
            return json.load(response)

    async def tick(self):
        """One due-time calculation, not model polling. Exposed for clock-driven tests."""
        try:
            state = (await asyncio.to_thread(self.request)).get("schedule", {})
            due = max(state.get("nextDueAt", 0), state.get("lease", {}).get("expiresAt", 0)) / 1000
            if due <= self.now():
                await asyncio.to_thread(self.request, "scheduled")
                state = (await asyncio.to_thread(self.request)).get("schedule", {})
                due = max(state.get("nextDueAt", 0), state.get("lease", {}).get("expiresAt", 0)) / 1000
            return min(max(1.0, due - self.now()), await self._version_wait())
        except Exception as error:
            print(f"agentd: model discovery schedule unavailable: {type(error).__name__}; retrying the schedule in five minutes", file=sys.stderr, flush=True)
            return min(300.0, await self._version_wait())

    async def _version_wait(self):
        """Run this machine's runtime version check when it is due and say when the next one is. Never raises: a failed check must not
        disturb the model schedule, and the claim it saved means it is retried in four hours, not in a loop."""
        if self.version_check is None:
            return float("inf")
        try:
            if self.version_check.seconds_until_version_check() <= 0:
                await self.version_check.run_version_check()
            return max(1.0, self.version_check.seconds_until_version_check())
        except Exception as error:
            print(f"agentd: runtime version check failed: {type(error).__name__}", file=sys.stderr, flush=True)
            return 300.0

    def start(self, loop):
        if self.task is not None or os.environ.get("AGENTD_MODEL_DISCOVERY") == "0":
            return
        async def run():
            while True:
                await asyncio.sleep(await self.tick())
        self.task = loop.create_task(run())

    def close(self):
        if self.task is not None:
            self.task.cancel()
            self.task = None
