"""How a Codex error becomes a seat reason (codex_adapter.error_records -> unavailable.py). The messages are the real ones Thorne recorded on codex 0.167.1."""
import unittest

from agentd.codex_adapter import CodexAdapter, error_records, records_for
from agentd.tools import codex_servers


class CodexErrorTests(unittest.TestCase):
    def kind(self, err):
        return error_records(err)[0]["error"]

    def test_a_missing_login_in_the_plain_401_shape_is_an_authentication_failure(self):
        self.assertEqual(self.kind({"message": "unexpected status 401 Unauthorized: Missing bearer or basic authentication"}), "authentication_failed")
        self.assertEqual(self.kind({"message": "Missing bearer or basic authentication in header", "codexErrorInfo": "other"}), "authentication_failed")
        self.assertEqual(self.kind({"message": "You are not logged in. Please sign in again."}), "authentication_failed")

    def test_the_real_shape_a_typed_http_failure_with_status_401_or_403(self):
        real = {"message": "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses",
                "codexErrorInfo": {"httpConnectionFailed": {"httpStatusCode": 401}}}
        self.assertEqual(self.kind(real), "authentication_failed")
        self.assertEqual(self.kind(dict(real, codexErrorInfo={"httpConnectionFailed": {"httpStatusCode": 403}})), "authentication_failed")

    def test_other_http_statuses_are_something_else_even_if_the_text_says_unauthorized(self):
        for code in (400, 429, 500, 502, None):
            info = {"httpConnectionFailed": {"httpStatusCode": code}} if code else {"httpConnectionFailed": {}}
            self.assertEqual(self.kind({"message": "gateway said unauthorized", "codexErrorInfo": info}), "unknown", code)

    def test_the_typed_unauthorized_still_is(self):
        self.assertEqual(self.kind({"message": "x", "codexErrorInfo": "unauthorized"}), "authentication_failed")

    def test_limits_keep_their_reasons_even_when_the_text_mentions_a_number_like_401(self):
        self.assertEqual(self.kind({"message": "usage limit, try again in 401 minutes", "codexErrorInfo": "usageLimitExceeded"}), "rate_limit")
        self.assertEqual(self.kind({"message": "slow down", "codexErrorInfo": "rateLimitExceeded"}), "rate_limit")

    def test_other_errors_stay_unknown(self):
        self.assertEqual(self.kind({"message": "the model is overloaded"}), "unknown")
        self.assertEqual(self.kind({"message": "bad request", "codexErrorInfo": "badRequest"}), "unknown")
        self.assertEqual(self.kind({"message": "item 14010 failed"}), "unknown")        # "401" inside a longer number is not a status

    def test_a_typed_error_that_is_not_about_login_is_not_reclassified_by_its_text(self):
        self.assertEqual(self.kind({"message": "proxy said 401 Unauthorized", "codexErrorInfo": "badRequest"}), "unknown")

    def test_the_text_is_kept_for_the_message(self):
        self.assertIn("Missing bearer", error_records({"message": "401 Unauthorized: Missing bearer"})[0]["message"]["content"][0]["text"])

    def test_codex_0_174_0_spend_limit_and_overloaded_variants(self):
        from agentd.unavailable import classify_claude_error

        for variant in ("apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded"):
            with self.subTest(variant=variant):
                rec = error_records({"message": "You hit your spend cap set in your workspace.", "codexErrorInfo": variant})[0]
                self.assertEqual(rec["error"], "billing_error")
                self.assertEqual(classify_claude_error(rec, now=0)["reason"], "credit")

        overloaded = error_records({"message": "Server overloaded", "codexErrorInfo": "serverOverloaded"})[0]
        self.assertEqual(overloaded["error"], "overloaded")
        self.assertEqual(classify_claude_error(overloaded, now=0)["reason"], "rate_limit")



class CodexRecordTests(unittest.TestCase):
    def test_a_reasoning_summary_becomes_a_thinking_block(self):
        recs = records_for({"method": "item/completed", "params": {"item": {"type": "reasoning", "id": "r1", "summary": ["Checking 19 x 27", "= 513"]}}})
        self.assertEqual(recs[0]["message"]["content"], [{"type": "thinking", "thinking": "Checking 19 x 27\n= 513"}])
        self.assertEqual(records_for({"method": "item/completed", "params": {"item": {"type": "reasoning", "id": "r2", "summary": [], "content": []}}}), [])

    def test_the_answer_carries_the_context_share_from_the_apps_own_token_report(self):
        usage = {"last": {"inputTokens": 15000, "outputTokens": 50, "cachedInputTokens": 12000, "totalTokens": 15050}, "modelContextWindow": 200000}
        u = records_for({"method": "item/completed", "params": {"item": {"type": "agentMessage", "text": "hi"}}}, usage)[0]["message"]["usage"]
        self.assertEqual((u["context_pct"], u["context_window_size"]), (7.5, 200000))
        u = records_for({"method": "item/completed", "params": {"item": {"type": "agentMessage", "text": "hi"}}}, {"last": usage["last"]})[0]["message"]["usage"]
        self.assertNotIn("context_pct", u)                                  # no window reported: no invented figure



class CodexToolHealthTests(unittest.TestCase):
    """Codex tells the app-server's clients how each tool server started (mcpServer/startupStatus/updated): that is the seat's tool health."""
    def adapter(self):
        ad = CodexAdapter(0, "/tmp", "/tmp/none.jsonl")
        self.seen = []
        ad.on_mcp = lambda states: self.seen.append(states)
        return ad

    def test_each_startup_report_is_passed_on_with_everything_known_so_far(self):
        ad = self.adapter()
        ad._notify({"method": "mcpServer/startupStatus/updated", "params": {"name": "r39-live", "status": "starting"}})
        ad._notify({"method": "mcpServer/startupStatus/updated", "params": {"name": "r39-broken", "status": "failed", "error": "MCP client for `r39-broken` failed to start: No such file"}})
        ad._notify({"method": "mcpServer/startupStatus/updated", "params": {"name": "r39-live", "status": "ready"}})
        self.assertEqual(len(self.seen), 3)
        self.assertEqual(self.seen[-1]["r39-live"]["state"], "ready")
        self.assertEqual(self.seen[-1]["r39-broken"]["state"], "failed")

    def test_the_report_names_a_failed_server_with_its_reason_and_leaves_out_codex_own_apps(self):
        states = {"codex_apps": {"state": "ready"}, "r39-live": {"state": "ready", "error": None}, "r39-broken": {"state": "failed", "error": "No such file"}, "slow": {"state": "starting"}}
        self.assertEqual(codex_servers(states), [{"name": "r39-broken", "status": "failed", "detail": "No such file"},
                                                 {"name": "r39-live", "status": "connected", "detail": ""},
                                                 {"name": "slow", "status": "pending", "detail": ""}])


if __name__ == "__main__":
    unittest.main()
