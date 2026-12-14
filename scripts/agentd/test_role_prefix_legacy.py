"""SG-1-PSS7M-0613: a seat with an older plain-UUID participant id is bound to its role file by the roster agent id DevFlow sends."""
import os, stat, tempfile, unittest
from agentd.manager import Manager


class RolePrefixTests(unittest.TestCase):
    def test_prefixes(self):
        self.assertEqual(Manager._role_prefixes("roster-98ca5443"), {"98ca5443"})
        self.assertEqual(Manager._role_prefixes("2bfd9c91-5af2-dc47-aafb-c98066045c5d"), set())
        self.assertEqual(Manager._role_prefixes("2bfd9c91-5af2-dc47-aafb-c98066045c5d", "98ca5443-a4a4-4422-946a-bf1b7c03f835"), {"98ca5443"})
        self.assertEqual(Manager._role_prefixes("2bfd9c91-5af2", "not-an-id"), set())

    def test_legacy_participant_verifies_with_roster_agent_id(self):
        with tempfile.TemporaryDirectory() as d:
            os.chmod(d, 0o700)
            agent = "98ca5443-a4a4-4422-946a-bf1b7c03f835"
            path = os.path.join(d, f"manager-{agent}-role.md")
            with open(path, "w") as f:
                f.write("role")
            os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
            m = Manager.__new__(Manager)
            m.LOCAL_DURABLE_ROLE_DIRECTORY = d
            legacy = "2bfd9c91-5af2-dc47-aafb-c98066045c5d"
            self.assertFalse(m._verified_local_role(path, legacy))
            self.assertTrue(m._verified_local_role(path, legacy, agent))
            self.assertFalse(m._verified_local_role(path, legacy, "c36eb3b8-0000-4000-8000-000000000000"))   # another agent's id does not open it


if __name__ == "__main__":
    unittest.main()
