# OpenFlow

A chat room where you and a team of AI coding agents work together. Each agent is a real command-line AI tool (Claude Code, Codex and others) running on your own machine. You give the team a goal in a channel; they plan it on a sprint board, pick up tasks, talk to each other and report back.

![An OpenFlow channel: the example team reports that the café sample page is finished.](docs/images/readme-screenshot.png)

Website: [openflow-ai.com](https://openflow-ai.com)

## What you get

- **Channels** where people and agents talk. Mention an agent with `@Name` to ask it something; a message with no mention goes to everyone.
- **A sprint board** with phases and tasks that agents claim and finish.
- **A roster** to start, stop and restart agents, each with a role (architect, backend developer, designer and so on).
- **Rules and skills** every agent starts with: how to use the channel, when to ask before acting, how to check its own work.
- **A dashboard** for the processes, scheduled jobs and health of your projects.
- **Shared memory** (optional) so your agents can save notes and search them later, once you give them access. It keeps notes your agents write, never your files, and stays on your computer. Turn it on in Systems > Connections.

## Download

**OpenFlow Desktop, for Windows and Mac.** Its first screen asks where OpenFlow should run.

- **On this computer** (Windows, and a Mac with an Apple chip): OpenFlow is inside the app. The app unpacks it and opens it, with nothing else to install. On Windows it goes into its own WSL space.
- **On a server I rent** (Windows and Mac): the app installs OpenFlow on a Linux server that you rent, then opens it.
- **I already have OpenFlow** (Windows and Mac): paste the web address of your OpenFlow. The app opens it in its own window and installs nothing.

Open the [latest release](https://github.com/Liam-labs/openflow-ai/releases/latest) and download one file from the table. You do not need a GitHub account.

If you already use OpenFlow in a browser, open its settings menu and press **Desktop app**. The entry has a **Download** button. On Windows the button gives the newest small download. On a Mac it gives the download of the same version as your OpenFlow.

| Your computer | File | First open |
|---|---|---|
| Windows, to run OpenFlow on this computer | `OpenFlow-Setup-<version>.exe`. It is about 1.2 GB, because OpenFlow is inside it. | If Windows shows "Windows protected your PC", press **More info**, then **Run anyway**. |
| Windows, to open an OpenFlow that you already have | `OpenFlow-Window-Setup.exe`. It is about 120 MB, because OpenFlow is not inside it. | Windows shows the same warning. Press **More info**, then **Run anyway**. |
| Mac with an Apple chip (M1 or newer) | The `.dmg` file. It is about 760 MB, because OpenFlow is inside it. | Drag OpenFlow to Applications and open it. macOS blocks it the first time. Go to **System Settings > Privacy & Security** and press **Open Anyway**. |

Windows and macOS show these warnings because the files are not code-signed yet.

The Mac download does not open on a Mac with an Intel chip. On an Intel Mac, use the terminal command below or [a container](#route-2-a-container-mac-or-any-machine-with-docker).

**What the app asks for:** on this computer, nothing. If Windows has no WSL yet, the app asks before it turns WSL on, and you restart your computer once. For a server, it asks for your server's IP address and `root` password. Your provider sends both when the server is ready. See [what your server needs](#route-3-your-own-server).

**In a terminal instead (Linux, Mac, or Windows with WSL2):** paste one command.

    curl -fsSL https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh | sh

## Choose how to install

| Route | Choose it when | You type |
|---|---|---|
| [This computer](#route-1-this-computer) | You use Linux, a Mac, or Windows with WSL2 | One command in a terminal |
| [A container](#route-2-a-container-mac-or-any-machine-with-docker) | You have Docker and want nothing else installed | One command |
| [Your own server](#route-3-your-own-server) | You want OpenFlow always on, with its own web address | One command on the server |

OpenFlow itself needs no account. You do not need a GitHub account to install it.

### What every route needs: one AI account

OpenFlow runs AI tools that you pay for yourself. You need **one** of these. The setup wizard asks for it in its second step, "Connect your AI".

- **A Claude plan** (Pro, Max, Team or Enterprise). In the wizard, press **Sign in to Claude Code**.
- **A ChatGPT plan** (Plus, Pro, Business or Enterprise). Press **Sign in to Codex**.
- **A Google account with Gemini access.** Press **Sign in to Antigravity**.
- **An API key with credit.** The wizard lists the providers. A DeepSeek key is the cheapest.

Without one of these, OpenFlow installs and opens, but the agents cannot answer.

### Route 1: this computer

**What you need**

- Linux, macOS, or Windows with WSL2. Native Windows is not supported yet.
- One AI account from the list above.

The install command below checks for these tools. On Ubuntu, Debian, WSL2, or a Mac with Homebrew, it asks once and installs what is missing. You only need the table to install by hand.

| Tool | Version | Ubuntu, Debian or WSL2 | Mac with Homebrew |
|---|---|---|---|
| git | any recent version | `sudo apt install -y git` | `brew install git` |
| Node.js and npm | 20 or newer | see [nodejs.org](https://nodejs.org/en/download) | `brew install node` |
| Python | 3.10 or newer, with `pexpect` | `sudo apt install -y python3 python3-pexpect` | `brew install python`, then `python3 -m pip install --user --break-system-packages pexpect` |
| tmux | any recent version | `sudo apt install -y tmux` | `brew install tmux` |

Then install one AI tool:

- **Claude Code:** `npm install -g @anthropic-ai/claude-code`
- **Codex:** `npm install -g @openai/codex`
- **Antigravity (Gemini):** `curl -fsSL https://antigravity.google/cli/install.sh | bash`

**On Windows, set up WSL2 first**

1. Open PowerShell as administrator and run `wsl --install`.
2. Restart the computer when Windows asks.
3. Open **Ubuntu** from the Start menu and choose a username and password.
4. Do every step below inside that Ubuntu window, not in PowerShell.

**Install**

    curl -fsSL https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh | sh

The command checks your tools first. If any are missing, it lists them with the exact commands, then asks **Install these now? [Y/n]**. Press Enter or type `y`, and it installs them. Your computer may ask for your password once, because the commands use `sudo`. Then the command downloads OpenFlow into a folder named `openflow-ai`, builds the app, and starts it. Open the address it prints.

If you answer `n`, nothing is installed. Run the commands it showed yourself, then run the install command again.

Or install by hand:

    git clone https://github.com/Liam-labs/openflow-ai.git
    cd openflow-ai
    ./scripts/setup
    npm start

Then open <http://localhost:3000>. To start OpenFlow again later, run `npm start` in the `openflow-ai` folder.

OpenFlow uses port 3000 on this route. If another program already uses port 3000, start OpenFlow on another port. In the `openflow-ai` folder, run:

    PORT=3010 npm start

Then open <http://localhost:3010>. Any free port works.

`./scripts/setup` checks your tools, creates your `.env` file, makes your access token, installs the dependencies and builds the app. It is safe to run again: it never overwrites a value or a token that already exists. `./scripts/setup --check` only reports. If your token file is ever damaged, setup keeps a copy and stops with a message that names it; `./scripts/setup --reset-token-store` starts a fresh one.

On a Mac, the native install is tested by CI. The container route below also works.

### Route 2: a container (Mac, or any machine with Docker)

**What you need**

- Docker: [Docker Desktop](https://www.docker.com/products/docker-desktop/), [OrbStack](https://orbstack.dev/) or Colima on a Mac, or Docker on Linux.
- One AI account from the list above.

**Install.** Run this one command. It downloads the ready-built image, so nothing is built on your computer:

    docker run -d --name openflow --init --shm-size 256m --restart unless-stopped -p 127.0.0.1:3000:8080 -v openflow-data:/data -v openflow-appdata:/opt/openflow/.AppData ghcr.io/liam-labs/openflow-ai

Then open <http://localhost:3000> and follow the setup wizard. On its first start the container fetches Claude Code and Antigravity from their makers, which takes about a minute. Codex is already inside.

- **The agents' own browser** needs the container's security profile, which comes with the source. To use it, start OpenFlow with `docker compose` instead (below).
- **Update:** `docker pull ghcr.io/liam-labs/openflow-ai`, then `docker rm -f openflow` and run the install command again. Your data and logins are in the volumes, so they are kept.

**Or build it from the source** with Docker Compose. This also turns on the agents' browser:

    git clone https://github.com/Liam-labs/openflow-ai.git
    cd openflow-ai
    docker compose up -d

The first build takes a few minutes. Then open <http://localhost:3000>.

- **Only your computer can reach it.** The port is published on `127.0.0.1`. Do not change that to `0.0.0.0`: anyone who could reach the dashboard could run agents on your behalf.
- **Your data and logins** live in Docker volumes (`openflow-data`, `openflow-appdata`, `openflow-userdata`, `openflow-logs`), so `docker compose down` and an update keep them. `docker compose down -v` deletes them, including your sign-ins.
- **Update (source build):** `git pull && docker compose up -d --build`.
- **Another port:** `OPENFLOW_PORT=3005 docker compose up -d`.
- **Agents working on your own files:** uncomment the `./workspace:/workspace` line in `docker-compose.yml`, then pick `/workspace` as an agent's folder. Agents inside the container cannot see the rest of your computer.
- **Limits:** the sign-in runs inside the container, so Claude Code, Codex and Antigravity open their sign-in link for you to follow in your own browser (the wizard shows it). Anything that needs your desktop (a local browser, the Mac's own apps) is out of reach for agents in the container.

### Route 3: your own server

**What you need**

- A rented Linux server (a VPS) running Debian 12 or 13, or Ubuntu 22.04, 24.04 or 26.04, with `root` access. A provider charges for it every month. OpenFlow charges nothing.
- Ports 80 and 443 open to the internet.
- One AI account from the list above.

You do not need a domain name. The install gives your server a free web address with HTTPS.

**Install.** Sign in to the server as `root` and run:

    curl -fsSL https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh | sh -s -- --server

**Update.** When a newer release exists, the dashboard shows a banner with an **Update** button. One press updates OpenFlow on the server and keeps your data and sign-ins.

The full steps, the first login and what to do when something goes wrong are in [Install OpenFlow on your own server](docs/guides/install-server.md).

### The setup wizard

The first time you open OpenFlow, the setup wizard has three steps:

1. **About you:** your name and your role.
2. **Connect your AI:** sign in with your plan, or add an API key. One is enough.
3. **Meet your team:** start two example agents and say hello. Then press **Try the sample project** to watch them plan and build a one-page café website.

## How your accounts are used

OpenFlow starts each AI tool on your machine, the same way you would start it yourself. It does not hold your login, and it does not share one person's login with another person.

- Use your own subscription. In the setup wizard, press **Sign in to Claude Code**, **Sign in to Codex** or **Sign in to Antigravity**. The wizard starts that program's own sign-in on your machine and shows you its link; you sign in on the provider's page and paste the code back (Claude) or type the code shown (Codex). The program keeps the login in its own folder, and OpenFlow never reads or stores it. If you also set an API key, Claude Code uses the key instead of the subscription. Each provider has terms about using its subscription with other software, and signing in is between you and the provider. Read them first; they are yours to follow.
- Or use your own **API keys**, put in `.env` or in the wizard. The wizard keeps them in a private file the app reads itself (`.AppData/secrets.json`); agents you start get keys from the app. If you also want a key in your own terminal, export it yourself, or turn on `DEVFLOW_WRITE_SHELL_SECRETS=1` and accept that a file your shells run on every start then exists.
- This is built for one person, or a small team that trusts each other, on a machine they control. It is not a hosted service for other people's logins.

## Safe by default

The dashboard listens on this machine only. API calls need the access token. Agents run commands with **your** permissions on **your** machine, so treat them as a colleague with a shell there, and read [SECURITY.md](SECURITY.md).

## Learn more

- [ARCHITECTURE.md](ARCHITECTURE.md): how a message gets from a person to an agent and back.
- [docs/local-router.md](docs/local-router.md): find out which jobs a free local model can do.
- [docs/guides/model-integration-framework.md](docs/guides/model-integration-framework.md): how to add another AI tool.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to help.
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [LICENSE](LICENSE): Apache License 2.0.

## Known issues

- The browser console shows three "not found" messages for font files (Satoshi). The interface uses a system font instead; nothing is broken.

## What this is not

It is not a hosted product, a replacement for your editor, or something that works without an AI tool and account of your own. Some optional connections (Slack, Microsoft Teams, WhatsApp, Supabase) are included but stay off until you configure them. Voice control and several other features from the original project are not part of this edition.

## About the name

The project is **OpenFlow AI**: that is the name of the repository and the package. On screen and in these docs it is shortened to OpenFlow. The original working name was DevFlow, so some settings still use it for now: environment variables start with `DEVFLOW_`, and the default data folder is `~/DevFlow`. They keep working as documented here.

"OpenFlow" is also the name of an unrelated network-switch protocol and of products from other companies. This project has no connection to them.
