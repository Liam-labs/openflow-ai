"""Seats and lookups on a model the provider retired (the entry stays registered, flagged, until no seat uses it)."""
import os
import unittest

try:
    from . import manager as mg
except ImportError:      # run as a plain script folder
    import manager as mg

MODELS = [
    {"id": "g3", "apiId": "g3-api", "deprecated": True, "successor": "g4"},     # retired, listed BEFORE its successor
    {"id": "g4", "apiId": "g4-api", "aliases": ["g3", "g3-api", "g2"]},
    {"id": "live", "apiId": "live-api"},
]


class Successor(unittest.TestCase):
    def test_the_lookup_follows_the_successor_not_the_retired_entry(self):
        self.assertEqual(mg._find_model_entry(MODELS, "g3")["id"], "g4")
        self.assertEqual(mg._find_model_entry(MODELS, "g3-api")["id"], "g4")
        self.assertEqual(mg._find_model_entry(MODELS, "g2")["id"], "g4")
        self.assertEqual(mg._find_model_entry(MODELS, "live")["id"], "live")
        self.assertIsNone(mg._find_model_entry(MODELS, "nope"))

    def test_a_seat_on_a_retired_model_starts_on_the_successor_api_id(self):
        for old in ("g3", "g3-api", "g2"):
            self.assertEqual(mg.successor_model(old, MODELS), "g4-api")

    def test_a_live_or_unknown_or_empty_model_is_never_changed(self):
        for name in ("g4", "live", "nope", "", None):
            self.assertIsNone(mg.successor_model(name, MODELS))

    def test_the_api_id_lookup_used_by_seat_set_model_follows_the_successor(self):
        import tempfile, json
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "models.json")
            json.dump({"models": MODELS}, open(f, "w"))
            os.environ["DEVFLOW_MODELS_FILE"] = f
            try:
                self.assertEqual(mg._registry_models(), MODELS)
                m = mg._find_model_entry(mg._registry_models(), "g3")
                self.assertEqual(m.get("apiId"), "g4-api")
            finally:
                os.environ.pop("DEVFLOW_MODELS_FILE", None)


if __name__ == "__main__":
    unittest.main()
