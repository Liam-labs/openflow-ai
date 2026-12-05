# Releasing OpenFlow

OpenFlow releases are tagged from a clean, green commit on `main` only after the project owner approves publishing.

## Before you tag

1. Update the version in `package.json` if needed and add a matching section in [CHANGELOG.md](../CHANGELOG.md).
2. Confirm all required CI checks (`checks`, `mac`, and `smoke`) pass on the exact `main` commit.
3. Run the read-only release check on a clean checkout of `main`:

   ```bash
   ./scripts/release-check.sh
   ```

4. Fix every `FAIL` reported by `scripts/release-check.sh` before continuing. Review any `warn` lines and record why they are acceptable for the release.

## Cutting the release

1. Create an annotated tag matching `package.json`:

   ```bash
   git tag -a v0.1.0 -m "OpenFlow v0.1.0"
   git push origin v0.1.0
   ```

2. Publish the GitHub Release from that tag using the matching section of [CHANGELOG.md](../CHANGELOG.md).
3. Verify the published release notes and download assets match the tagged commit.
4. Wait for the **Published image** and **Desktop app** workflows of the release to finish. Then confirm that the release has these four files:

   - `OpenFlow-Setup-<version>.exe`, the full Windows download.
   - `OpenFlow-Window-Setup.exe`, the small Windows download.
   - `OpenFlow-<version>.dmg`, the Mac download.
   - `openflow-linux-x64.tar.gz`, the OpenFlow archive. The small Windows download fetches it when a person chooses **On this computer**.

5. Confirm that the small Windows download answers at its fixed address. The command must print `200`:

   ```bash
   curl -sIL -o /dev/null -w '%{http_code}\n' https://github.com/Liam-labs/openflow-ai/releases/latest/download/OpenFlow-Window-Setup.exe
   ```

   The **Desktop app** entry of every OpenFlow, whatever its version, links to that address. A latest release without `OpenFlow-Window-Setup.exe` breaks the **Download for Windows** button for everybody. If the file is missing, open the failed **Desktop app** run of the release in GitHub Actions and press **Re-run jobs** before you announce the release.
