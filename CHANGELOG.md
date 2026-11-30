# Changelog

All notable changes to OpenFlow are recorded in this file.

## [0.1.0] - Unreleased

Initial public release candidate of OpenFlow AI (self-hosted multi-agent workspace).

### Added

- **Local and container install:** Native setup script (`./scripts/setup`) for Linux, macOS, and WSL2, plus Docker Compose support (`docker compose up -d`) bound to `127.0.0.1` by default.
- **Server mode and automatic HTTPS:** `./scripts/setup-server` configures server mode (`DEVFLOW_SERVER_MODE=1`, `DEVFLOW_REQUIRE_TOKEN=1`), claims a free `*.my.openflow-ai.com` hostname with automatic Let's Encrypt HTTPS via Caddy, and issues a one-time first-login code.
- **Password sign-in and encrypted key store:** First-run owner login gate, encrypted local secret store, and an approval-gated credential broker for agent launches and provider key tests.
- **Setup wizard and Setup assistant:** Guided first-run wizard, Connections directory, optional wizards for Tailscale, Cloudflare, browser automation, and shared agent memory, plus Jack the Setup Assistant.
- **Non-Windows terminal and silent-agent guidance:** Plain-English attach commands (`tmux attach` or `docker compose exec`) when a native terminal window cannot be opened, and a 45-second silent-agent notice in chat.
- **Remote screenshot device registry:** Device enrolment from a signed-in session, long-poll capture hand-off without open inbound ports, pause/revoke controls, and an activity log.
- **Model features API:** Server catalog, provider key checks, and suggest-only Overwatch configuration.
- **Automated quality gates:** Pull request CI covering ownership rules, TypeScript typecheck, changed-file lint, unit tests, public docs link and privacy checks, outbound host checks, secret scanning, container smoke tests, and native macOS checks.
