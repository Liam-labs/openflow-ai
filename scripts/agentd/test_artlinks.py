"""N7: links in a posted reply become artifact links. The rules (where a file may live, what is refused, how many, how big) on their own."""
import os
import tempfile
import unittest

from agentd import artlinks


class ArtLinkTests(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(self.d, True))
        self.seat = os.path.join(self.d, "Team", "Dixon")
        self.proj = os.path.join(self.d)
        os.makedirs(os.path.join(self.seat, "plans"))
        os.makedirs(os.path.join(self.d, "outside"))
        self.folders = [self.seat, self.proj]
        self.published = []

    def w(self, rel, data=b"hello", base=None):
        p = os.path.join(base or self.seat, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)
        return p

    def pub(self, title, name, data, src):
        self.published.append((title, name, data, src))
        return f"id{len(self.published)}", None

    def run_t(self, text, **kw):
        return artlinks.transform(text, self.folders, kw.pop("publish", self.pub), sleep=lambda s: None)

    def test_a_plan_and_a_png_publish_and_the_links_become_artifact_links(self):
        self.w("plans/Plan.md", b"# Approval plan\nbody")
        png = self.w("shot.png", b"\x89PNG\r\n\x1a\n" + b"\0" * 20)
        out, res = self.run_t(f"Done: [Approval plan](plans/Plan.md) and [the shot]({png}). Also [a site](https://example.com/x) and [top](#top).")
        self.assertEqual(out, "Done: [Approval plan](artifact:id1) and [the shot](artifact:id2). Also [a site](https://example.com/x) and [top](#top).")
        self.assertEqual([p[0] for p in self.published], ["Approval plan", "the shot"])
        self.assertEqual(self.published[0][3], os.path.realpath(os.path.join(self.seat, "plans", "Plan.md")))     # the real path is the stable key for versions
        self.assertTrue(all(r["ok"] for r in res))

    def test_a_sandboxed_seats_file_exists_only_in_its_share_folder_and_is_found_by_relative_or_absolute_path(self):
        """N9 (13 Nov): the seat writes plan.md at its project path, which the manager reaches through the seat's own folder. Both spellings must publish."""
        share = os.path.join(self.d, "share", "agent-zzn9")
        self.w("plan.md", b"# Blue plan\nbody", base=share)
        project = os.path.join(self.d, "proj", "Team", "ZZN9")                       # what the seat sees: nothing is here for the manager
        os.makedirs(project)
        folders, aliases = [project, share], [(project, share)]
        out, res = artlinks.transform(f"See [Blue plan](plan.md) and [again]({project}/plan.md).", folders, self.pub, sleep=lambda s: None, aliases=aliases)
        self.assertEqual(out, "See [Blue plan](artifact:id1) and [again](artifact:id2).")
        self.assertTrue(all(r["ok"] for r in res), res)
        self.assertEqual(self.published[0][3], os.path.realpath(os.path.join(share, "plan.md")))
        out2, res2 = artlinks.transform(f"[x]({project}/plan.md)", [project], self.pub, sleep=lambda s: None)      # no alias: still just not found
        self.assertFalse(res2[0]["ok"])
        outside = self.w("secret-notes.md", b"x", base=os.path.join(self.d, "elsewhere"))
        out3, res3 = artlinks.transform(f"[y]({outside})", folders, self.pub, sleep=lambda s: None, aliases=aliases)
        self.assertEqual(res3[0]["why"], "it is outside the agent's own folders")
        self.w(".env", b"A=1", base=share)                                          # a credentials file in the share is still refused by name
        out4, res4 = artlinks.transform("[e](.env)", folders, self.pub, sleep=lambda s: None, aliases=aliases)
        self.assertFalse(res4[0]["ok"])

    def test_a_link_text_that_is_only_the_file_name_takes_the_heading_or_the_title(self):
        self.w("plans/Plan.md", b"\n# Real heading\nx")
        self.w("page.html", b"<html><head><title>My page</title></head></html>")
        self.run_t("[Plan.md](plans/Plan.md) [page](page.html) [page.html](page.html)")
        self.assertEqual([p[0] for p in self.published], ["Real heading", "My page", "My page"])    # a link text that is only the name (with or without the extension) takes the title

    def test_a_60_mb_video_stays_a_plain_link_with_its_size(self):
        big = self.w("big.mp4", b"x")
        real = os.path.realpath(big)
        orig = os.path.getsize
        try:
            os.path.getsize = lambda p: 60 * 1048576 if os.path.realpath(p) == real else orig(p)
            self.w("plans/Plan.md", b"# Plan")
            out, res = self.run_t("[Plan](plans/Plan.md) [Render](big.mp4)")
        finally:
            os.path.getsize = orig
        self.assertIn("[Plan](artifact:id1)", out)
        self.assertIn("[Render](big.mp4)", out)
        self.assertIn("big.mp4 is 60 MB, over the 50 MB limit for the panel, so it is only a link.", out)
        self.assertEqual(len(self.published), 1)

    def test_secrets_are_refused_by_place_name_and_content(self):
        self.w(".env", b"A=1")
        self.w("server.pem", b"-----BEGIN PRIVATE KEY-----\nabc")
        self.w("notes.txt", b"my key is sk-abcdefghijklmnopqrstuvwxyz0123")
        self.w("cfg.json", b'{"api_key": "abcdefghijklmnopqrstuvwxyz123456"}')
        os.makedirs(os.path.join(self.seat, ".ssh"))
        self.w(".ssh/known", b"x")
        self.w("ok.md", b"# fine")
        out, res = self.run_t("[e](.env) [k](server.pem) [n](notes.txt) [c](cfg.json) [s](.ssh/known) [ok](ok.md)")
        self.assertEqual([p[1] for p in self.published], ["ok.md"])
        for name in (".env", "server.pem", "notes.txt", "cfg.json", "known"):
            self.assertIn(f"{name} was not shown:", out)
        self.assertIn("[e](.env)", out)                                  # refused links stay as written
        self.assertIn("[ok](artifact:id1)", out)

    def test_a_file_outside_the_agents_folders_is_refused_and_a_missing_one_is_just_text(self):
        other = os.path.join(tempfile.mkdtemp(), "x.md")
        with open(other, "w") as f:
            f.write("# x")
        self.addCleanup(os.unlink, other)
        out, res = self.run_t(f"[a]({other}) [b](nothing.md) [c](../../../../etc/hostname)")
        self.assertEqual(self.published, [])
        self.assertIn("x.md was not shown: it is outside the agent's own folders.", out)
        self.assertNotIn("nothing.md was not shown", out)                # not a file: nothing worth saying
        self.assertEqual([r["ok"] for r in res], [False, False, False])

    def test_a_symlink_out_of_the_folders_is_refused(self):
        target = os.path.join(tempfile.mkdtemp(), "t.md")
        with open(target, "w") as f:
            f.write("# t")
        os.symlink(target, os.path.join(self.seat, "link.md"))
        out, res = self.run_t("[l](link.md)")
        self.assertEqual(self.published, [])
        self.assertIn("outside the agent's own folders", out)

    def test_at_most_ten_files_per_reply(self):
        for i in range(12):
            self.w(f"f{i}.md", b"# f")
        out, res = self.run_t(" ".join(f"[f{i}](f{i}.md)" for i in range(12)))
        self.assertEqual(len(self.published), 10)
        self.assertIn("[f10](f10.md)", out)
        self.assertEqual(sum(1 for r in res if not r["ok"]), 2)

    def test_a_file_still_being_written_stays_a_link(self):
        self.w("render.mp4", b"x")
        sizes = iter([100, 100, 200])      # the size check, then two looks a second apart
        orig = os.path.getsize
        try:
            os.path.getsize = lambda p: next(sizes) if p.endswith("render.mp4") else orig(p)
            out, _ = artlinks.transform("[r](render.mp4)", self.folders, self.pub, sleep=lambda s: None)
        finally:
            os.path.getsize = orig
        self.assertEqual(self.published, [])
        self.assertIn("is still being written", out)

    def test_a_refusal_from_devflow_or_an_error_leaves_the_link_and_says_so_and_never_raises(self):
        self.w("a.md", b"# a")
        self.w("b.md", b"# b")
        out, res = self.run_t("[a](a.md) [b](b.md)", publish=lambda t, n, d, s: (None, "A channel holds at most 200 artifacts") if n == "a.md" else (_ for _ in ()).throw(RuntimeError("boom")))
        self.assertIn("[a](a.md)", out)
        self.assertIn("a.md could not be put in the panel (A channel holds at most 200 artifacts)", out)
        self.assertIn("b.md could not be put in the panel (boom)", out)
        self.assertEqual([r["ok"] for r in res], [False, False])

    def test_text_without_local_links_is_returned_untouched(self):
        t = "No files. [site](https://x.y) ![img](pic.png) [mail](mailto:a@b.c)"
        self.assertEqual(self.run_t(t), (t, []))


if __name__ == "__main__":
    unittest.main()
