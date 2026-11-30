# First login on a server

New to this? Follow [Install OpenFlow on your own server](install-server.md) first. This page explains how the setup code and the owner login work.

A server install requires a login even when requests arrive through a local reverse proxy. The installer creates a random setup code. It stores only the code's hash. The code expires after 60 minutes and can create one owner login. Starting or restarting the container keeps an unexpired code. It issues a new code only when the old one has expired.

## Server releases

The one-command server install (`install.sh --server`, which OpenFlow Desktop also runs) works on Debian 12 and 13, and Ubuntu 22.04, 24.04 and 26.04. On any other release it stops before it changes anything. It installs Docker and its Compose plugin from [Docker's package source](https://docs.docker.com/engine/install/), and Caddy from [Caddy's](https://caddyserver.com/docs/install). If Docker is already there, it leaves it alone and adds only a missing Compose plugin.

## Docker with HTTPS

On a Linux VPS with Docker installed, run:

```sh
./scripts/setup-server
```

The installer automatically claims a free name, proves control of the server,
configures Caddy and verifies HTTPS. The wizard displays that address without
asking the owner to choose or configure DNS. Caddy must be able to receive
connections on ports 80 and 443. The application's published port stays on
loopback. See [install names](install-name.md) for failure handling and updates.

Issue a first-login code on the server with `docker exec openflow python3 scripts/setup-code.py`. Open `/setup` on your HTTPS hostname. Enter the code and choose a password. A successful claim creates the password and signs that browser in. It does not require an API token in the browser.

If the code expires, or the container restarts before you use it, issue a new one with the same command.

An existing owner password prevents issuing or claiming another first-login code. If you lose your password, run `docker exec -it openflow scripts/devflow-password set` on the server and choose a new one. Do not share setup codes, passwords or container startup logs.

The container's health check uses its own access token internally. The health API stays protected from anonymous requests.

## Native installation

Run `./scripts/setup --server`. The installer obtains the managed hostname and
HTTPS, writes the permitted address, and prints a one-time code after
installation. Operators with an existing hostname and proxy can still supply
`--host your-server.example.org` explicitly.

## Test status

The backend has focused tests for concurrent claims, expired codes, repeated use, password reset, rate limits, session cookies and cross-site requests. A production Docker build and live API checks pass on an isolated VPS install. The owner login survives a container restart. The complete browser journey is under test. The first-login screen is a separate change and must be included before this journey is available.
