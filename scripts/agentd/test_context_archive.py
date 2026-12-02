import asyncio
import json
from types import SimpleNamespace

import pytest

from agentd import channel_server
from agentd.context_archive import first_prompt_history, read_context_archive
from agentd.context_file import ContextFile
from agentd.manager import Manager, Refused


def test_old_tool_results_can_be_read_in_full_without_the_writer_lock(tmp_path):
    store = ContextFile(str(tmp_path))
    original = "courier RED-OAK-67\n" + ("x" * 100_000) + "\nTOOL-TAIL-804"
    try:
        store.append({"kind": "tool_result", "id": "tool-a", "binding": "same-seat", "content": original})
        committed = store.offset
        store.append({"kind": "user", "id": "new", "binding": "same-seat", "content": "UNCOMMITTED-PROBE"})
        after = read_context_archive(str(tmp_path), committed, {"action": "search", "query": "TOOL-TAIL-804"})
        assert [hit["sequence"] for hit in after["matches"]] == [1]
        assert not read_context_archive(str(tmp_path), committed, {"action": "search", "query": "UNCOMMITTED-PROBE"})["matches"]
        pages, cursor = [], 0
        before = (tmp_path / "conversation.jsonl").read_bytes()
        while cursor is not None:
            page = read_context_archive(str(tmp_path), committed, {"action": "read", "sequence": 1, "offset": cursor})
            pages.append(page["text"])
            cursor = page["nextOffset"]
        assert json.loads("".join(pages)) == {"id": "tool-a", "kind": "tool_result", "content": original}
        assert (tmp_path / "conversation.jsonl").read_bytes() == before
    finally:
        store.close()


def test_archive_is_bound_to_the_seats_logical_conversation(tmp_path):
    folder = tmp_path / "context" / "logical-own"
    store = ContextFile(str(folder))
    other = ContextFile(str(tmp_path / "context" / "logical-other"))
    try:
        store.append({"kind": "user", "id": "own", "binding": "own", "content": "OWN-SENTINEL"})
        other.append({"kind": "user", "id": "other", "binding": "other", "content": "NEIGHBOR-SENTINEL"})
        manager = SimpleNamespace(dir=str(tmp_path))
        manager._switch_history_snapshot = lambda rec: Manager._switch_history_snapshot(manager, rec)
        seat = SimpleNamespace(rec={"portable_history_tool": True, "state": "idle", "owner": "manager", "logical_session_id": "logical-own",
                                    "context": {"complete": True, "offset": store.offset}})
        own = asyncio.run(Manager._seat_context_archive(manager, seat, {"action": "read", "sequence": 1}))
        assert "OWN-SENTINEL" in own["text"]
        with pytest.raises(ValueError, match="record number"):
            asyncio.run(Manager._seat_context_archive(manager, seat, {"action": "read", "sequence": 1, "logical_id": "logical-other"}))
        seat.rec["context"]["complete"] = False
        with pytest.raises(Refused, match="no complete"):
            asyncio.run(Manager._seat_context_archive(manager, seat, {"action": "read", "sequence": 1}))
    finally:
        store.close()
        other.close()


def test_context_only_mcp_exposes_only_scoped_archive_reads(monkeypatch):
    sent, calls = [], []
    monkeypatch.setattr(channel_server, "send", sent.append)

    def call(method, params):
        calls.append((method, params))
        return {"text": "archive"}

    link = SimpleNamespace(call=call)
    channel_server.handle({"method": "tools/list", "id": 1}, link, "seat", context_only=True)
    assert [tool["name"] for tool in sent[-1]["result"]["tools"]] == ["context_archive"]
    channel_server.handle({"method": "tools/call", "id": 2, "params": {"name": "context_archive",
                          "arguments": {"action": "read", "sequence": 1, "toolSummary": "Read earlier code"}}}, link, "seat", context_only=True)
    channel_server.handle({"method": "tools/call", "id": 3, "params": {"name": "message"}}, link, "seat", context_only=True)
    assert calls == [("seat.tool", {"tool": "context_archive", "args": {"action": "read", "sequence": 1}})]
    assert sent[-1]["result"]["isError"] is True

def test_direct_context_is_bounded_labelled_and_reads_only_the_frozen_history(tmp_path):
    store = ContextFile(str(tmp_path))
    try:
        store.append({"kind": "user", "id": "original", "binding": "own", "content": "EARLIER-DIRECT-CODE"})
        committed = store.offset
        store.append({"kind": "user", "id": "later", "binding": "own", "content": "LATER-UNCOMMITTED"})
        text, facts = first_prompt_history(str(tmp_path), committed, 2_000)
        assert text.startswith("Earlier conversation records supplied by Session Manager")
        assert "EARLIER-DIRECT-CODE" in text and "LATER-UNCOMMITTED" not in text
        assert len(text) <= 2_000 and facts["direct_records"] == 1
    finally:
        store.close()

def test_old_snapshot_remains_readable_during_live_replay(tmp_path):
    origin = "switch-01M7TEDDSDVEJBZWZFVTBZJE0T"
    directory = tmp_path / "context" / "logical-own" / origin
    store = ContextFile(str(directory))
    try:
        store.append({"kind": "user", "id": "original", "binding": "own", "content": "ORIGINAL-ARCHIVE"})
        manager = SimpleNamespace(dir=str(tmp_path))
        manager._switch_history_snapshot = lambda rec: Manager._switch_history_snapshot(manager, rec)
        seat = SimpleNamespace(rec={"state": "working", "owner": "manager", "portable_history_tool": True,
                                    "logical_session_id": "logical-own", "start_id": origin,
                                    "context": {"complete": False, "offset": 0}})
        result = asyncio.run(Manager._seat_context_archive(manager, seat, {"action": "read", "sequence": 1}))
        assert "ORIGINAL-ARCHIVE" in result["text"]
    finally:
        store.close()
