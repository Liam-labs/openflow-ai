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
