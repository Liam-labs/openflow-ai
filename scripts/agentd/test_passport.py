"""Tests for passport photo MRZ parsing, stand-ins, and memory-only lookup."""
import unittest

from scripts.agentd import passport


def _make_mrz(surname, given, doc_num, nat, dob_yymmdd, sex, exp_yymmdd, issuing="GBR"):
    l1 = f"P<{issuing:<3}{surname}<<{given}".replace(" ", "<")[:44].ljust(44, "<")
    doc_field = f"{doc_num:<9}"[:9]
    doc_cd = passport.mrz_check_digit(doc_field)
    dob_cd = passport.mrz_check_digit(dob_yymmdd)
    exp_cd = passport.mrz_check_digit(exp_yymmdd)
    opt = "<" * 14
    opt_cd = "<"
    comp = doc_field + doc_cd + dob_yymmdd + dob_cd + exp_yymmdd + exp_cd + opt + opt_cd
    comp_cd = passport.mrz_check_digit(comp)
    l2 = doc_field + doc_cd + f"{nat:<3}"[:3] + dob_yymmdd + dob_cd + sex + exp_yymmdd + exp_cd + opt + opt_cd + comp_cd
    return l1, l2


class PassportTest(unittest.TestCase):
    def test_parse_mrz_valid_and_check_digits(self):
        l1, l2 = _make_mrz("ERIKSSON", "ANNA MARIA", "L898902C3", "GBR", "740812", "F", "320415")
        rec = passport.parse_mrz(l1, l2)
        self.assertIsNotNone(rec)
        self.assertEqual(rec["document_number"], "L898902C3")
        self.assertEqual(rec["surname"], "Eriksson")
        self.assertEqual(rec["given_names"], "Anna Maria")
        self.assertEqual(rec["first_name"], "Anna")
        self.assertEqual(rec["nationality"], "United Kingdom")
        self.assertEqual(rec["issuing_country"], "United Kingdom")
        self.assertEqual(rec["dob"], "1974-08-12")
        self.assertEqual((rec["dob_day"], rec["dob_month"], rec["dob_year"]), ("12", "08", "1974"))
        self.assertEqual(rec["expiry"], "2032-04-15")
        self.assertEqual((rec["expiry_day"], rec["expiry_month"], rec["expiry_year"]), ("15", "04", "2032"))

    def test_parse_mrz_rejects_bad_check_digit(self):
        l1, l2 = _make_mrz("ERIKSSON", "ANNA", "L898902C3", "GBR", "740812", "F", "320415")
        bad_cd = str((int(l2[9]) + 1) % 10)
        bad_l2 = l2[:9] + bad_cd + l2[10:]
        self.assertIsNone(passport.parse_mrz(l1, bad_l2))

    def test_stand_in_parsing(self):
        self.assertEqual(passport.stand_in("passport number 1"), ("passport_number", "1"))
        self.assertEqual(passport.stand_in("  PASSPORT   EXPIRY   DAY  4 "), ("passport_expiry_day", "4"))
        self.assertEqual(passport.stand_in("passport dob year 2"), ("passport_dob_year", "2"))
        self.assertIsNone(passport.stand_in("passport number 1 extra"))
        self.assertIsNone(passport.stand_in("reference A"))
        self.assertIsNone(passport.stand_in("passport number 0"))

    def test_lookup_hides_secrets_and_drops_photo_bytes(self):
        l1, l2 = _make_mrz("DOE", "JANE", "AB1234567", "GBR", "900102", "F", "310607")
        rec = passport.parse_mrz(l1, l2)
        seen_buffers = []

        def fake_fetch(count):
            self.assertEqual(count, 1)
            bufs = [b"fake-jpeg-bytes"]
            seen_buffers.append(bufs)
            return bufs

        view, secrets = passport.lookup({"count": 1}, fetcher=fake_fetch, reader=lambda raw: rec)
        self.assertEqual(seen_buffers[0], [])  # photo buffer list cleared in finally
        self.assertEqual(view["photos_read"], 1)
        self.assertTrue(view["photos_deleted"])
        self.assertEqual(view["passengers"][0]["first_name"], "Jane")
        # Real secrets never appear in view
        view_text = str(view)
        self.assertNotIn("AB1234567", view_text)
        self.assertNotIn("1990-01-02", view_text)
        self.assertNotIn("2031-06-07", view_text)
        self.assertNotIn("Doe", view_text)
        # Real secrets are stored under stand-in keys
        self.assertEqual(secrets[("passport_number", "1")], "AB1234567")
        self.assertEqual(secrets[("passport_expiry_month", "1")], "06")
        self.assertEqual(secrets[("passport_dob_year", "1")], "1990")

    def test_parse_mrz_from_lines_ignores_noise(self):
        l1, l2 = _make_mrz("ERIKSSON", "ANNA MARIA", "L898902C3", "GBR", "740812", "F", "320415")
        rec = passport._parse_mrz_from_lines(["PASSPORT", "UNITED KINGDOM", l1, l2, "extra"])
        self.assertIsNotNone(rec)
        self.assertEqual(rec["first_name"], "Anna")
        self.assertEqual(rec["document_number"], "L898902C3")

    def test_read_passport_image_reports_reader_unavailable_instead_of_blaming_photo(self):
        with self.assertRaises(passport.Stop) as ctx:
            passport.read_passport_image(
                b"not-a-jpeg",
                ollama_url="http://127.0.0.1:1/api/chat",
                models=("fake-model",),
                timeout=1,
                use_ocr=False,
            )
        self.assertIn("timed out or was unavailable", str(ctx.exception))

    def test_record_from_op_item_and_lookup_from_onepassword(self):
        item = {
            "id": "abc123",
            "title": "Passport — Jane",
            "fields": [
                {"label": "first_name", "value": "Jane"},
                {"label": "given_names", "value": "Jane Maria"},
                {"label": "surname", "value": "Doe"},
                {"label": "nationality", "value": "United Kingdom"},
                {"label": "nationality_code", "value": "GBR"},
                {"label": "date_of_birth", "value": "1990-01-02"},
                {"label": "sex", "value": "F"},
                {"label": "passport_number", "value": "AB1234567"},
                {"label": "issuing_country", "value": "United Kingdom"},
                {"label": "issuing_country_code", "value": "GBR"},
                {"label": "expiry_date", "value": "2031-06-07"},
            ],
        }
        rec = passport._record_from_op_item(item)
        self.assertIsNotNone(rec)
        view, secrets = passport.lookup(
            {"count": 1},
            onepassword_fetcher=lambda: ([rec], "DevFlow Automation"),
        )
        self.assertEqual(view["source"], "1password")
        self.assertEqual(view["vault"], "DevFlow Automation")
        self.assertEqual(view["passports_loaded"], 1)
        self.assertEqual(view["passengers"][0]["first_name"], "Jane")
        view_text = str(view)
        self.assertNotIn("AB1234567", view_text)
        self.assertNotIn("1990-01-02", view_text)
        self.assertNotIn("2031-06-07", view_text)
        self.assertNotIn("Doe", view_text)
        self.assertEqual(secrets[("passport_number", "1")], "AB1234567")
        self.assertEqual(secrets[("passport_dob_day", "1")], "02")
        self.assertEqual(secrets[("passport_expiry_year", "1")], "2031")

    def test_lookup_from_onepassword_refuses_when_fewer_than_count(self):
        with self.assertRaises(passport.Stop) as ctx:
            passport.lookup({"count": 4}, onepassword_fetcher=lambda: ([], "DevFlow Automation"))
        self.assertIn("fewer than 4", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
