#!/bin/sh
# One-line installer for OpenFlow:
#   Local machine:  curl -fsSL https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh | sh
#   Bare VPS:       curl -fsSL https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh | sh -s -- --server
# Local mode checks for git, clones/updates OpenFlow, and runs ./scripts/setup (installs nothing by itself).
# Server mode (--server) installs Docker, Compose, Caddy, git and Python cryptography on Debian/Ubuntu,
# clones/updates OpenFlow, runs ./scripts/setup-server, and prints OPENFLOW_RESULT {"url":"...","setupCode":"..."}.
set -eu

REPO_URL="${OPENFLOW_REPO_URL:-https://github.com/Liam-labs/openflow-ai.git}"
SERVER_MODE=0
FORWARD_ARGS=""

# Separate --server from flags forwarded to setup / setup-server without losing argument quoting.
COUNT=$#
I=0
while [ "$I" -lt "$COUNT" ]; do
    ARG=$1
    shift
    I=$((I + 1))
    if [ "$ARG" = "--server" ]; then
        SERVER_MODE=1
    else
        set -- "$@" "$ARG"
    fi
done

if [ "$SERVER_MODE" = 1 ]; then
    TARGET_DIR="${OPENFLOW_DIR:-/opt/openflow-ai}"
else
    TARGET_DIR="${OPENFLOW_DIR:-openflow-ai}"
fi

git_install_hint() {
    os=$(uname -s 2>/dev/null || echo unknown)
    if [ "$os" = "Darwin" ]; then
        echo "brew install git"
    elif command -v apt-get >/dev/null 2>&1; then
        echo "sudo apt install -y git"
    elif command -v dnf >/dev/null 2>&1; then
        echo "sudo dnf install -y git"
    elif command -v pacman >/dev/null 2>&1; then
        echo "sudo pacman -S --needed git"
    elif command -v zypper >/dev/null 2>&1; then
        echo "sudo zypper install git"
    else
        echo "install git with your system's package manager"
    fi
}

has_docker_compose() {
    command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1
}

install_server_packages() {
    if [ "$(id -u)" != 0 ] && [ "${OPENFLOW_INSTALL_NO_SUDO:-0}" != 1 ]; then
        if command -v sudo >/dev/null 2>&1; then
            exec sudo -E sh "$0" --server "$@"
        fi
        echo "install: --server requires root privileges (run as root or install sudo)." >&2
        exit 1
    fi

    NEED_PKGS=""
    command -v git >/dev/null 2>&1 || NEED_PKGS="$NEED_PKGS git"
    command -v python3 >/dev/null 2>&1 || NEED_PKGS="$NEED_PKGS python3"
    python3 -c "import cryptography" >/dev/null 2>&1 || NEED_PKGS="$NEED_PKGS python3-cryptography"
    command -v caddy >/dev/null 2>&1 || NEED_PKGS="$NEED_PKGS caddy"
    command -v docker >/dev/null 2>&1 || NEED_PKGS="$NEED_PKGS docker.io"

    NEED_COMPOSE=0
    has_docker_compose || NEED_COMPOSE=1

    if [ -n "$NEED_PKGS" ] || [ "$NEED_COMPOSE" = 1 ]; then
        if ! command -v apt-get >/dev/null 2>&1; then
            echo "install: --server auto-install supports Debian and Ubuntu (apt-get). Install git, Docker, Docker Compose plugin, Caddy, and python3-cryptography first." >&2
            exit 1
        fi
        echo "[1/4] Installing required server packages (Docker, Compose, Caddy, git)..."
        export DEBIAN_FRONTEND=noninteractive
        apt-get update -y
        if [ -n "$NEED_PKGS" ]; then
            # shellcheck disable=SC2086
            apt-get install -y $NEED_PKGS
        fi
        if ! has_docker_compose; then
            apt-get install -y docker-compose-v2 2>/dev/null || apt-get install -y docker-compose-plugin
        fi
    else
        echo "[1/4] Required server packages are already installed."
    fi

    if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
        systemctl enable --now docker >/dev/null 2>&1 || true
    fi
}

sync_checkout() {
    if [ -d "$TARGET_DIR/.git" ]; then
        echo "Updating existing OpenFlow checkout in $TARGET_DIR ..."
        git -C "$TARGET_DIR" pull --ff-only
    elif [ -e "$TARGET_DIR" ]; then
        echo "install: '$TARGET_DIR' already exists and is not an OpenFlow git checkout." >&2
        echo "  Choose another folder with OPENFLOW_DIR=/path/to/folder or move '$TARGET_DIR' aside." >&2
        exit 1
    else
        echo "Cloning OpenFlow into $TARGET_DIR ..."
        mkdir -p "$(dirname "$TARGET_DIR")"
        git clone "$REPO_URL" "$TARGET_DIR"
    fi
}

if [ "$SERVER_MODE" = 1 ]; then
    install_server_packages "$@"
    echo "[2/4] Downloading OpenFlow..."
    sync_checkout
    echo "[3/4] Configuring HTTPS, managed hostname, and container..."
    cd "$TARGET_DIR"
    exec ./scripts/setup-server "$@"
fi

if ! command -v git >/dev/null 2>&1; then
    echo "install: git is required before OpenFlow can be downloaded." >&2
    echo "  Install git first: $(git_install_hint)" >&2
    echo "  Then run this command again." >&2
    exit 1
fi

sync_checkout
cd "$TARGET_DIR"
exec ./scripts/setup "$@"
