"""B7 (fa8e6403): the first board write after a manager restart.

The seat's channel server keeps one connection to the manager. When the manager restarts, that connection is dead. The first write used to fail with "the board acknowledgement
was lost" although nothing had been sent, because a failure while WRITING the request looked the same as a closed connection while WAITING for the answer. Now a request that
never left is retried once on a fresh connection; a request that may have reached the manager is never repeated blind.

A fake manager (a real unix socket server on a temp path) can restart, drop a connection after reading a request, or greet a client without the seat-task capability."""
import json
import os
import socket
import tempfile
import threading
import unittest

from agentd import channel_server as cs


class SendProxy:
    """A socket whose send can be replaced (a real socket's send is read-only); everything else is the real socket."""

    def __init__(self, real, send=None):
        self._real = real
        self._send = send

    def send(self, data):
        return (self._send or self._real.send)(data)

    def __getattr__(self, name):
        return getattr(self._real, name)


class FakeManager:
    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix="b7-")
        self.path = os.path.join(self.dir, "agentd.sock")
        self.generation = 0
        self.requests = []            # (generation, method, action)
        self.connections = []
        self.listener = None
        self.mode = "normal"          # normal | eof_after_request | no_tasks_capability
        self.start()

    def start(self, mode="normal"):
        self.generation += 1
        self.mode = mode
        listener = socket.socket(socket.AF_UNIX)
        listener.bind(self.path)
        listener.listen(8)
        self.listener = listener
        generation = self.generation

        def accept():
            while True:
                try:
                    conn, _ = listener.accept()
                except OSError:
                    return
                self.connections.append(conn)
                threading.Thread(target=self.handle, args=(conn, generation), daemon=True).start()
        threading.Thread(target=accept, daemon=True).start()

    def restart(self, mode="normal"):
        """The manager process dies: its listener and every open connection close. A new one listens at the same path."""
        old_connections, self.connections = self.connections, []
        self.listener.close()
        os.unlink(self.path)
        self.start(mode)                                  # the replacement is listening BEFORE the old connections drop, so a client that reconnects at once finds it
        for conn in old_connections:
            try:
                conn.shutdown(socket.SHUT_RDWR)
                conn.close()
            except OSError:
                pass

    def handle(self, conn, generation):
        f = conn.makefile("rwb", buffering=0)
        try:
            for line in f:
                try:
                    request = json.loads(line)
                except ValueError:
                    continue
                method = request["method"]
                action = (request.get("params", {}).get("body") or {}).get("action")
                self.requests.append((generation, method, action))
                if method == "hello" and self.mode == "refuse_hello":
                    f.write((json.dumps({"id": request["id"], "ok": False, "error": {"reason": "hello refused"}}) + "\n").encode())
                    continue
                if method == "hello":
                    capabilities = [] if self.mode == "no_tasks_capability" else ["seat.tasks.v1"]
                    result = {"capabilities": capabilities}
                elif self.mode == "eof_then_refuse_hello" and method == "seat.api" and action != "tasks.list":
                    self.restart("refuse_hello")                  # the write arrived; the manager dies and its replacement (already listening when this returns) refuses every greeting
                    return
                elif self.mode == "list_eof_then_refuse_hello" and method == "seat.api" and action == "tasks.list":
                    self.restart("refuse_hello")                  # a read-only request arrives, the manager dies, its replacement (already listening) refuses the greeting
                    return
                elif self.mode == "list_eof_then_die" and method == "seat.api" and action == "tasks.list":
                    self.listener.close()                        # a read-only request arrives, the manager dies before answering, and nothing listens any more
                    os.unlink(self.path)
                    conn.close()
                    return
                elif self.mode in ("eof_after_request", "eof_then_die") and method == "seat.api" and action != "tasks.list":
                    if self.mode == "eof_then_die":              # and nothing listens any more: a reconnect is refused
                        self.listener.close()
                        os.unlink(self.path)
                    conn.close()                                 # the request arrived and the manager dies before it answers
                    return
                else:
                    result = {"success": True, "data": {"echo": action or method}}
                f.write((json.dumps({"id": request["id"], "ok": True, "result": result}) + "\n").encode())
        except OSError:
            pass

    def seen(self, generation=None, method="seat.api", action=None):
        return [r for r in self.requests if (generation is None or r[0] == generation) and r[1] == method and (action is None or r[2] == action)]

    def close(self):
        try:
            self.listener.close()
        except OSError:
            pass
        for conn in self.connections:
            try:
                conn.close()
            except OSError:
                pass


UPDATE = {"body": {"action": "tasks.update", "taskId": "t1", "notes": "x"}}
LIST = {"body": {"action": "tasks.list"}}


class ReconnectTests(unittest.TestCase):
    def setUp(self):
        self.manager = FakeManager()
        self.addCleanup(self.manager.close)
        self.link = cs.ManagerLink(self.manager.dir, "tok", seat_scoped=True)
        self.link.s.settimeout(3)                      # a request that is never completed must fail the test fast, not hang it
        self.assertTrue(self.link.task_available())
        self.assertEqual(self.link.call("seat.api", UPDATE)["data"]["echo"], "tasks.update")     # a normal write before the restart

    def test_the_first_write_after_a_restart_lands_with_no_manual_list_and_is_sent_exactly_once(self):
        self.manager.restart()
        answer = self.link.call("seat.api", UPDATE)
        self.assertEqual(answer["data"]["echo"], "tasks.update")
        self.assertEqual(len(self.manager.seen(generation=2, action="tasks.update")), 1)             # no double write
        order = [(g, m) for g, m, _ in self.manager.requests if g == 2]
        self.assertEqual(order, [(2, "hello"), (2, "seat.api")])                                      # the manager is greeted again BEFORE the retry

    def test_a_dead_connection_that_never_sent_is_retried_for_every_method_not_only_the_board(self):
        self.manager.restart()
        self.assertEqual(self.link.call("who", {"query": "x"})["data"]["echo"], "who")
        self.assertEqual(len(self.manager.seen(generation=2, method="who")), 1)

    def test_an_answer_lost_after_the_request_was_written_still_refuses_and_never_writes_twice(self):
        self.manager.restart("eof_after_request")                                                     # the new manager reads the request, then dies before answering
        with self.assertRaisesRegex(RuntimeError, "acknowledgement was lost; list the task before retrying"):
            self.link.call("seat.api", UPDATE)
        self.assertEqual(len(self.manager.seen(generation=2, action="tasks.update")), 1)             # it arrived once and was not sent again
        self.assertEqual(len(self.manager.seen(action="tasks.update")), 2)                           # one before the restart, one after, nothing more

    def test_an_ambiguous_write_whose_reconnect_is_refused_keeps_the_acknowledgement_lost_guidance(self):
        """Riley's review of B7: the caller must not see ConnectionRefusedError and lose the warning that the write may already have landed."""
        self.manager.mode = "eof_then_die"                                                            # the manager reads the write, dies, and nothing listens afterwards
        with self.assertRaisesRegex(RuntimeError, "acknowledgement was lost; list the task before retrying") as caught:
            self.link.call("seat.api", UPDATE)
        self.assertIsInstance(caught.exception.__cause__, OSError)                                    # the reconnect failure is kept as the cause
        self.assertEqual(len(self.manager.seen(action="tasks.update")), 2)                           # the setUp write and this one, each exactly once

    def test_an_ambiguous_write_whose_replacement_manager_refuses_hello_keeps_the_guidance_and_chains_the_refusal(self):
        """Riley's second review of B7: the replacement answers but refuses the greeting; the caller must not see 'hello refused' alone."""
        self.manager.mode = "eof_then_refuse_hello"
        with self.assertRaisesRegex(RuntimeError, "acknowledgement was lost; list the task before retrying") as caught:
            self.link.call("seat.api", UPDATE)
        cause = caught.exception.__cause__
        self.assertIsInstance(cause, RuntimeError)
        self.assertIn("hello refused", str(cause))                                                    # the refusal is the cause, visible to anyone who looks
        self.assertEqual(len(self.manager.seen(generation=1, action="tasks.update")), 2)             # the first manager recorded exactly one write for this call (plus the setUp one)
        self.assertEqual(self.manager.seen(generation=2, action="tasks.update"), [])                 # and nothing was sent to the replacement

    def test_a_dead_send_whose_replacement_refuses_hello_says_nothing_was_written(self):
        self.manager.restart("refuse_hello")
        with self.assertRaisesRegex(RuntimeError, "could not be reached; nothing was written") as caught:
            self.link.call("seat.api", UPDATE)
        self.assertIn("hello refused", str(caught.exception.__cause__))
        self.assertEqual(self.manager.seen(generation=2, action="tasks.update"), [])

    def test_a_read_only_call_whose_replacement_refuses_hello_raises_the_refusal_itself(self):
        self.manager.mode = "list_eof_then_refuse_hello"
        with self.assertRaisesRegex(RuntimeError, "hello refused"):
            self.link.call("seat.api", LIST)
        self.assertEqual(len(self.manager.seen(action="tasks.list")), 1)                              # a list wrote nothing and was not sent twice

    def test_a_read_only_call_whose_reconnect_is_refused_raises_the_connection_error_itself(self):
        self.manager.mode = "list_eof_then_die"
        with self.assertRaises(OSError) as caught:                                                    # FileNotFoundError or ConnectionRefusedError: the real reconnect failure
            self.link.call("seat.api", LIST)
        self.assertNotIsInstance(caught.exception, RuntimeError)                                      # a list wrote nothing, so there is no write warning to give
        self.assertEqual(len(self.manager.seen(action="tasks.list")), 1)                              # and it was not sent twice

    def test_a_connection_that_cannot_be_reopened_after_a_dead_send_says_nothing_was_written(self):
        self.manager.restart()
        self.manager.listener.close()
        os.unlink(self.manager.path)                                                                  # the new manager is gone again before the retry
        with self.assertRaisesRegex(RuntimeError, "could not be reached; nothing was written"):
            self.link.call("seat.api", UPDATE)
        self.assertEqual(self.manager.seen(generation=2, action="tasks.update"), [])

    def test_a_read_only_list_is_repeated_after_a_lost_answer(self):
        self.manager.restart("eof_after_request")
        self.assertEqual(self.link.call("seat.api", LIST)["data"]["echo"], "tasks.list")             # tasks.list is answered normally in this mode anyway
        self.manager.connections[0].close()                                                            # then the connection drops under the next list
        self.assertEqual(self.link.call("seat.api", LIST)["data"]["echo"], "tasks.list")

    def test_a_connection_that_fails_to_send_twice_raises_and_writes_nothing(self):
        self.manager.restart()
        real_reopen = self.link._reopen

        def reopen_to_a_dead_socket():
            real_reopen()
            self.link.s.shutdown(socket.SHUT_RDWR)                                                      # the fresh connection is unusable too: nothing can be sent
        self.link._reopen = reopen_to_a_dead_socket
        with self.assertRaisesRegex(RuntimeError, "could not be reached; nothing was written"):
            self.link.call("seat.api", UPDATE)
        self.assertEqual(self.manager.seen(generation=2, action="tasks.update"), [])

    def test_a_reconnect_to_a_manager_without_the_seat_task_capability_refuses_and_sends_no_write(self):
        self.manager.restart("no_tasks_capability")
        with self.assertRaisesRegex(RuntimeError, "does not offer seat-scoped tasks"):
            self.link.call("seat.api", UPDATE)
        self.assertEqual(self.manager.seen(generation=2, action="tasks.update"), [])
        self.assertEqual([m for g, m, _ in self.manager.requests if g == 2], ["hello"])               # greeted, then stopped before any request

    def test_a_short_write_is_completed_and_the_request_arrives_whole_and_once(self):
        real_send = self.link.s.send
        sizes = []

        def three_bytes_at_a_time(data):
            n = real_send(data[:3])
            sizes.append(n)
            return n
        self.link.s = SendProxy(self.link.s, three_bytes_at_a_time)
        self.assertEqual(self.link.call("seat.api", UPDATE)["data"]["echo"], "tasks.update")
        self.assertGreater(len(sizes), 5)                                                               # it really was sent in pieces
        self.assertEqual(len(self.manager.seen(generation=1, action="tasks.update")), 2)               # the setUp write and this one, each once

    def test_a_failure_after_part_of_the_request_went_out_is_not_retried(self):
        real_send = self.link.s.send
        calls = []

        def five_bytes_then_fail(data):
            calls.append(len(data))
            if len(calls) == 1:
                return real_send(data[:5])
            raise BrokenPipeError(32, "Broken pipe")
        self.link.s = SendProxy(self.link.s, five_bytes_then_fail)
        with self.assertRaisesRegex(RuntimeError, "acknowledgement was lost"):
            self.link.call("seat.api", UPDATE)                                                          # part of the line is out: the outcome is unknown, so no blind retry
        self.assertEqual(len(self.manager.seen(generation=1, action="tasks.update")), 1)               # only the setUp write: the half line never became a request, and nothing was repeated

    def test_a_send_that_takes_no_bytes_at_all_is_a_closed_connection_and_is_retried_once(self):
        calls = []

        def takes_nothing(data):
            calls.append(len(data))
            if len(calls) > 50:
                raise AssertionError("send was called again and again: the zero-byte case loops for ever")
            return 0
        self.link.s = SendProxy(self.link.s, takes_nothing)
        self.assertEqual(self.link.call("seat.api", UPDATE)["data"]["echo"], "tasks.update")        # NotSent, then one retry on a fresh connection
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(self.manager.seen(action="tasks.update")), 2)                           # the setUp write and the retried one, each once

    def test_a_send_that_takes_some_bytes_and_then_none_keeps_the_uncertain_outcome_for_a_write(self):
        real_send = self.link.s.send
        calls = []

        def five_then_nothing(data):
            calls.append(len(data))
            if len(calls) > 50:
                raise AssertionError("send was called again and again: the zero-byte case loops for ever")
            return real_send(data[:5]) if len(calls) == 1 else 0
        self.link.s = SendProxy(self.link.s, five_then_nothing)
        with self.assertRaisesRegex(RuntimeError, "acknowledgement was lost; list the task before retrying"):
            self.link.call("seat.api", UPDATE)
        self.assertEqual(len(self.manager.seen(action="tasks.update")), 1)                           # only the setUp write: the half line never became a request, nothing was repeated

    def test_the_connection_works_normally_after_the_retry(self):
        self.manager.restart()
        self.link.call("seat.api", UPDATE)
        self.assertEqual(self.link.call("seat.api", UPDATE)["data"]["echo"], "tasks.update")
        self.assertEqual(len(self.manager.seen(generation=2, action="tasks.update")), 2)
        self.assertEqual([m for g, m, _ in self.manager.requests if g == 2].count("hello"), 1)          # one greeting, not one per call


class NotSentTests(unittest.TestCase):
    def test_not_sent_is_a_connection_error_so_existing_handlers_still_catch_it(self):
        self.assertTrue(issubclass(cs.NotSent, ConnectionError))

    def test_a_send_that_fails_on_the_first_byte_is_not_sent_and_one_that_fails_later_is_not(self):
        link = cs.ManagerLink.__new__(cs.ManagerLink)

        class Dead:
            def send(self, data):
                raise BrokenPipeError(32, "Broken pipe")
        link.s = Dead()
        with self.assertRaises(cs.NotSent):
            link._send(b"hello\n")

        class Late:
            calls = 0

            def send(self, data):
                Late.calls += 1
                if Late.calls == 1:
                    return 2
                raise BrokenPipeError(32, "Broken pipe")
        link.s = Late()
        with self.assertRaises(BrokenPipeError) as caught:
            link._send(b"hello\n")
        self.assertNotIsInstance(caught.exception, cs.NotSent)


class PusherAgainstAManagerThatKeepsTheConnectionOpen(unittest.TestCase):
    """SG-2-AB9VN-0066: the manager running today can answer a delivery-stream request "still starting" and keep the connection open. The pusher must not wait on it."""

    def test_a_refused_stream_request_is_asked_again_on_a_new_connection(self):
        folder = tempfile.mkdtemp(prefix="pusher-")
        listener = socket.socket(socket.AF_UNIX)
        listener.bind(os.path.join(folder, "agentd.sock"))
        listener.listen(8)
        asked, open_connections, twice = [], [], threading.Event()

        def handle(conn):
            f = conn.makefile("rwb", buffering=0)
            for line in f:
                request = json.loads(line)
                if request["method"] == "hello":
                    answer = {"id": request["id"], "ok": True, "result": {"capabilities": []}}
                else:
                    asked.append(request["params"]["seat_id"])
                    if len(asked) > 1:
                        twice.set()
                    answer = {"id": request["id"], "ok": False, "error": {"reason": "the manager is still starting", "pending": True}}
                try:
                    f.write((json.dumps(answer) + "\n").encode())
                except OSError:
                    return

        def accept():
            while True:
                try:
                    conn, _ = listener.accept()
                except OSError:
                    return
                open_connections.append(conn)                        # the fake never closes it
                threading.Thread(target=handle, args=(conn,), daemon=True).start()
        threading.Thread(target=accept, daemon=True).start()
        self.addCleanup(listener.close)
        threading.Thread(target=cs.pusher, args=(folder, "tok", "seat-1"), daemon=True).start()
        self.assertTrue(twice.wait(6), f"asked {len(asked)} time(s)")
        self.assertEqual(set(asked), {"seat-1"})


if __name__ == "__main__":
    unittest.main()
