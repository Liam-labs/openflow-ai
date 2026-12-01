"""Concurrent single-agent rollout tests (F19 / S3O-RNSFT-0023).

Runs two single-agent rollouts at the same moment in a fresh state folder
20 times and verifies that neither agent is dropped from agents.json, both
get their Personality.md and Directives.md files, and sync.py --verify-only
exits 0 every time.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]


def test_parallel_single_agent_rollouts_preserve_both_agents(tmp_path: Path) -> None:
    for run in range(20):
        run_root = tmp_path / f"run-{run:02d}"
        df = run_root / "devflow"
        df.mkdir(parents=True)
        (df / "data").symlink_to(REPO / "data")
        (df / "scripts").symlink_to(REPO / "scripts")
        (df / ".AppData").mkdir()
        home = run_root / "home"
        home.mkdir()
        team_dir = run_root / "project" / "Team"
        team_dir.mkdir(parents=True)

        env = {
            **os.environ,
            "DEVFLOW_HOME": str(df),
            "HOME": str(home),
            "CODEX_HOME": str(home / ".codex"),
        }
        rollout = str(df / "scripts" / "rollout-agent-dirs.py")
        cmd_mckay = [
            sys.executable, rollout,
            "--single-agent",
            "--name", "McKay",
            "--working-dir", str(team_dir),
            "--role-slug", "backend-dev",
            "--personality", "mckay",
        ]
        cmd_jack = [
            sys.executable, rollout,
            "--single-agent",
            "--name", "Jack",
            "--working-dir", str(team_dir),
            "--role-slug", "team-lead",
            "--personality", "jack",
        ]

        p1 = subprocess.Popen(cmd_mckay, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        p2 = subprocess.Popen(cmd_jack, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        o1, e1 = p1.communicate(timeout=60)
        o2, e2 = p2.communicate(timeout=60)

        assert p1.returncode == 0, f"run {run}: McKay rollout failed:\n{o1}\n{e1}"
        assert p2.returncode == 0, f"run {run}: Jack rollout failed:\n{o2}\n{e2}"

        agents_file = df / ".AppData" / "scaffolding" / "agents.json"
        names = sorted(a["name"] for a in json.loads(agents_file.read_text(encoding="utf-8"))["agents"])
        assert names == ["Jack", "McKay"], f"run {run}: expected both agents in agents.json, got {names}"

        for name in ("Jack", "McKay"):
            rules = team_dir / name / ".claude" / "rules"
            assert (rules / "Personality.md").exists(), f"run {run}: {name} missing Personality.md"
            assert (rules / "Directives.md").exists(), f"run {run}: {name} missing Directives.md"

        verify = subprocess.run(
            [sys.executable, str(df / "data" / "scaffolding" / "sync.py"), "--verify-only"],
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert verify.returncode == 0, f"run {run}: sync.py --verify-only failed:\n{verify.stdout}\n{verify.stderr}"
