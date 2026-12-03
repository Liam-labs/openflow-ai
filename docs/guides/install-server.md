# Install OpenFlow on your own server

This page takes you from a new rented server to the OpenFlow setup wizard. You type one command. You do not need a domain name.

## What you need

| You need | Detail |
|---|---|
| A rented Linux server (a VPS) | Any provider. The provider charges you every month, and the price depends on the provider and the size. OpenFlow charges nothing. |
| A supported system | Debian 12 or 13, or Ubuntu 22.04, 24.04 or 26.04. We tested 26.04 on a real server. Our automatic tests install the packages on all five in containers. |
| Size | We run OpenFlow on a server with 4 CPU cores and 16 GB of memory. We have not tested smaller servers. We suggest at least 4 GB of memory. The install downloads a ready-built image, so the server does not build the app. |
| `root` access | The server's address and its `root` password or SSH key. Your provider sends these when the server is ready. |
| Ports 80 and 443 open | Both must be reachable from the internet. Check your provider's firewall page. |
| One AI account | A Claude plan, a ChatGPT plan, a Google account with Gemini access, or an API key with credit. You connect it in the setup wizard. |

## 1. Install

Sign in to the server as `root`. Then run:

    curl -fsSL https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh | sh -s -- --server

The command does this:

1. It installs Docker, Caddy and git if they are missing. Docker and Caddy come from their makers' own package sources. If Docker is already there, it keeps it.
2. It downloads OpenFlow into `/opt/openflow-ai`.
3. It gives your server a free web address and gets an HTTPS certificate.
4. It downloads the ready-built OpenFlow image and starts it. Your server builds nothing. If the download fails, the install builds the app on the server instead, and that takes several minutes.

When it finishes, it says `[4/4] OpenFlow is installed.` and prints your address:

    OpenFlow address: https://calm-otter-4821.my.openflow-ai.com

Write the address down. Your address has different words and a different number.

## 2. Get a setup code

The first login needs a one-time setup code. Run this on the server:

    docker exec openflow python3 scripts/setup-code.py

It prints a code. The code works for 60 minutes and only once. The setup page shows this command too.

The install also prints a setup code. It is in the last line the install prints, after `"setupCode"`. You can use that code and skip the command. If you do run the command, use the new code, because the new code replaces the old one.

## 3. Choose your password

1. Open your address in a browser and add `/setup` to the end. For example: `https://calm-otter-4821.my.openflow-ai.com/setup`.
2. Enter the setup code.
3. Choose a password with at least 12 characters. A few ordinary words in a row is fine.

The setup wizard then opens. It has three steps: **About you**, **Connect your AI** and **Meet your team**.

## If something goes wrong

**"That setup code is invalid or expired."**
Run the command from step 2 again and use the new code. A code stops working after 60 minutes, after one use, or when a newer code replaces it.

**The address does not open.**
On its first start, OpenFlow fetches Claude Code and Antigravity from their makers. This takes about a minute, and the address does not answer until the fetch finishes. If the address still does not open after a few minutes, check that ports 80 and 443 are open in your provider's firewall.

**You lost your password.**
Run this on the server and choose a new one:

    docker exec -it openflow scripts/devflow-password set

**The install says "this server runs" a system, then stops.**
That system is not supported. Nothing was changed. Reinstall the server with one of the systems above from your provider's control panel, then run the install command again.

**The install says the free-name service refused, or could not reach the server.**
The last line says why and what to do, for example wait a day or open port 80. Then run the install command again. A server that already has a name keeps it.

## About your free web address

- **The name is random.** You cannot choose it.
- **Nobody else sees your traffic.** The name points straight at your server.
- **The name renews itself.** The names service releases a name that has not checked in for 30 days. The install sets up a timer on the server that checks in every week, so you do nothing. If a renewal fails, the bell at the top of the dashboard shows a warning with the reason, and the server tries again the next week. To try at once, run the install command again.
- **Keep the key.** The key that proves the name is yours is in `/var/lib/openflow-install-name/openflow-ai` on the server. Include that folder in your backups.
- **If the names service cannot be reached,** the install uses an address that ends in `.sslip.io`. It works the same way.

## Use the desktop app

OpenFlow Desktop for Windows and Mac does steps 1 to 3 for you. You type the server's address and its `root` password, and the app does the rest. Download it from the [latest release](https://github.com/Liam-labs/openflow-ai/releases/latest). Take the `.exe` file for Windows or the `.dmg` file for Mac. You do not need a GitHub account.

Windows and macOS show a warning the first time you open the app, because the files are not code-signed yet. [The app's own page](../../desktop/README.md) says how to open it. A test installs with the Mac download on a Mac test machine. We ran the Windows download from start to finish on a Windows 11 computer, and its three starter agents answered. Nobody outside our team has run either download yet.

The app turns off password login on the server only after the install has worked. After that, use the app or your provider's web console to reach the server.

## Start, stop and update

- **Update from the dashboard:** when a newer OpenFlow release exists, the dashboard shows a banner with an **Update** button. Press it. The server downloads the new release and restarts OpenFlow, which takes about two minutes. Agents that are working stop. If the new release does not start properly, the server goes back to the release it had, and the banner says so.
- **On v0.1.4 only:** after you press **Update**, the banner keeps showing the **Update** button. The update still runs. Press once, wait about a minute for **New version ready**, then reload the page.
- **Update from the server:** run the install command from step 1 again. A server installed before v0.1.4 needs this once to get the **Update** button. The install command also installs a release that the dashboard update went back from.
- **If an update fails,** this command shows what the update did: `journalctl -u openflow-update-openflow-ai.service -n 50 --no-pager`
- **Turn the release check off:** the check is one request to `github.com`, at most once every six hours. To stop it, add the line `OPENFLOW_UPDATE_CHECK=0` to the file `/opt/openflow-ai/.env`, then run the install command from step 1 again. The banner and the **Update** button go away with it.
- **Stop:** `docker stop openflow`
- **Start:** `docker start openflow`

Do not run `docker compose up` in `/opt/openflow-ai` by hand. Without the settings that the install command adds, that command builds OpenFlow from source and starts it without your web address. If that has happened, run the install command again.

Your data and sign-ins are kept in Docker volumes. `docker compose down -v` deletes them.

## More detail

- [First login on a server](server-first-login.md): how the setup code and the owner login work.
- [Give a server its free OpenFlow name](install-name.md): how the name is claimed, and how to diagnose a failed claim.
