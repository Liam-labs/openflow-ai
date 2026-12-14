"""python3 -m unittest agentd.test_seat_secrets   (from ~/DevFlow/scripts)"""
import os
import shutil
import stat
import tempfile
import unittest

from agentd.manager import read_secret_files
from agentd.seat_secrets import write


class SeatSecrets(unittest.TestCase):
    def setUp(self):
        self.home, self.run = tempfile.mkdtemp(), tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True); self.addCleanup(shutil.rmtree, self.run, True)

    def test_the_manager_reads_back_exactly_what_was_written_and_only_the_owner_can(self):
        self.assertEqual(write(["A", "B"], {"A": "made$up`x\\y", "B": 'with "quotes"', "OTHER": "not listed"}, self.run, self.home), [])
        self.assertEqual(read_secret_files(home=self.home), {"A": "made$up`x\\y", "B": 'with "quotes"'})
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.run, "secrets.env")).st_mode), 0o600)
        self.assertEqual(os.listdir(self.run), ["secrets.env"])

    def test_a_rotated_value_replaces_the_old_one(self):
        write(["A"], {"A": "old"}, self.run, self.home); write(["A"], {"A": "new"}, self.run, self.home)
        self.assertEqual(read_secret_files(home=self.home), {"A": "new"})

    def test_a_missing_or_unwritable_value_is_named_and_left_out(self):
        self.assertEqual(write(["A", "GONE", "QUOTE"], {"A": "ok", "QUOTE": "it's"}, self.run, self.home), ["GONE", "QUOTE"])
        self.assertEqual(read_secret_files(home=self.home), {"A": "ok"})

    def test_home_secrets_is_never_read(self):
        with open(os.path.join(self.home, ".secrets"), "w") as f: f.write("A=from_the_old_file\n")
        self.assertEqual(read_secret_files(home=self.home), {})
