#!/bin/sh
# One-line installer for OpenFlow:
#   Local machine:  curl -fsSL https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh | sh
#   Bare VPS:       curl -fsSL https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh | sh -s -- --server
# Local mode checks for git, clones/updates OpenFlow, and runs ./scripts/setup (installs nothing by itself).
# Server mode (--server) runs on Debian 12 and 13 and Ubuntu 22.04, 24.04 and 26.04. It installs Docker and Compose from
# Docker's package source, Caddy from Caddy's, and git and Python cryptography from the system's,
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

# The releases a server install is tested on (CI runs docker/vps-install-test.sh on each). Keep the docs in step.
SUPPORTED_RELEASES="Debian 12 and 13, and Ubuntu 22.04, 24.04 and 26.04"

check_server_release() {
    os_file=${OPENFLOW_OS_RELEASE:-/etc/os-release}
    os_id=$( (. "$os_file" && printf '%s' "${ID:-}") 2>/dev/null || true)
    os_version=$( (. "$os_file" && printf '%s' "${VERSION_ID:-}") 2>/dev/null || true)
    case "$os_id $os_version" in
        "debian 12" | "debian 13" | "ubuntu 22.04" | "ubuntu 24.04" | "ubuntu 26.04") return 0 ;;
    esac
    found=$( (. "$os_file" && printf '%s' "${PRETTY_NAME:-}") 2>/dev/null || true)
    echo "install: this server runs ${found:-an unknown system}. A server install works on $SUPPORTED_RELEASES." >&2
    echo "  Reinstall the server with one of those releases, then run this again. Nothing was changed." >&2
    exit 1
}

# A new server often updates itself in the background, so wait for that instead of failing.
apt_get() {
    apt-get -o DPkg::Lock::Timeout=300 "$@" </dev/null
}

# add_apt_source NAME KEY_URL "REPOSITORY SUITE COMPONENT"
add_apt_source() {
    apt_root=${OPENFLOW_APT_ROOT:-/etc/apt}
    mkdir -p "$apt_root/keyrings" "$apt_root/sources.list.d"
    key="$apt_root/keyrings/openflow-$1.asc"
    if ! curl -fsSL "$2" -o "$key.tmp"; then
        rm -f "$key.tmp"
        echo "install: error: could not download the package key from $2. Check the server's internet connection, then run this again." >&2
        exit 1
    fi
    mv "$key.tmp" "$key"
    chmod 644 "$key"
    # Leave an existing source for the same repository alone: apt refuses two entries with different keys.
    repository=${3%% *}
    if ! grep -rqsF "$repository" "$apt_root/sources.list" "$apt_root/sources.list.d"; then
        echo "deb [signed-by=$key] $3" > "$apt_root/sources.list.d/openflow-$1.list"
    fi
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
    NEED_CADDY=0
    command -v caddy >/dev/null 2>&1 || NEED_CADDY=1
    NEED_DOCKER=0
    command -v docker >/dev/null 2>&1 || NEED_DOCKER=1
    NEED_COMPOSE=0
    has_docker_compose || NEED_COMPOSE=1

    if [ -z "$NEED_PKGS" ] && [ "$NEED_CADDY$NEED_DOCKER$NEED_COMPOSE" = 000 ]; then
        echo "[1/4] Required server packages are already installed."
    else
        if ! command -v apt-get >/dev/null 2>&1; then
            echo "install: --server auto-install needs apt-get. Install git, Docker, Docker Compose plugin, Caddy, and python3-cryptography first." >&2
            exit 1
        fi
        echo "[1/4] Installing required server packages (Docker, Compose, Caddy, git)..."
        export DEBIAN_FRONTEND=noninteractive
        apt_get update
        # shellcheck disable=SC2086
        apt_get install -y ca-certificates curl $NEED_PKGS

        # Docker and Caddy come from their own makers' package sources. The system's own packages
        # lack the Compose plugin (Debian) or Caddy (Ubuntu 22.04) on some supported releases.
        docker_pkgs=""
        if [ "$NEED_DOCKER" = 1 ]; then
            docker_pkgs="docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin"
        elif [ "$NEED_COMPOSE" = 1 ]; then
            # Docker is already here: add only the plugin and leave their Docker alone.
            docker_pkgs="docker-compose-plugin"
        fi
        if [ -n "$docker_pkgs" ]; then
            codename=$( (. "${OPENFLOW_OS_RELEASE:-/etc/os-release}" && printf '%s' "$VERSION_CODENAME") )
            add_apt_source docker "https://download.docker.com/linux/$os_id/gpg" "https://download.docker.com/linux/$os_id $codename stable"
        fi
        if [ "$NEED_CADDY" = 1 ]; then
            add_apt_source caddy "https://dl.cloudsmith.io/public/caddy/stable/gpg.key" "https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main"
        fi
        if [ -n "$docker_pkgs" ] || [ "$NEED_CADDY" = 1 ]; then
            apt_get update
            caddy_pkg=""
            [ "$NEED_CADDY" = 0 ] || caddy_pkg="caddy"
            # shellcheck disable=SC2086
            apt_get install -y $docker_pkgs $caddy_pkg
        fi
        if ! has_docker_compose; then
            echo "install: error: Docker Compose still does not run after the install." >&2
            exit 1
        fi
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
    check_server_release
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
