#!/bin/sh
# One-line installer for OpenFlow:
#   curl -fsSL https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh | sh
# Checks for git, clones (or updates) OpenFlow, and runs ./scripts/setup. Installs nothing by itself.
set -eu

REPO_URL="${OPENFLOW_REPO_URL:-https://github.com/Liam-labs/openflow-ai.git}"
TARGET_DIR="${OPENFLOW_DIR:-openflow-ai}"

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

if ! command -v git >/dev/null 2>&1; then
    echo "install: git is required before OpenFlow can be downloaded." >&2
    echo "  Install git first: $(git_install_hint)" >&2
    echo "  Then run this command again." >&2
    exit 1
fi

if [ -d "$TARGET_DIR/.git" ]; then
    echo "Updating existing OpenFlow checkout in $TARGET_DIR ..."
    git -C "$TARGET_DIR" pull --ff-only
elif [ -e "$TARGET_DIR" ]; then
    echo "install: '$TARGET_DIR' already exists and is not an OpenFlow git checkout." >&2
    echo "  Choose another folder with OPENFLOW_DIR=/path/to/folder or move '$TARGET_DIR' aside." >&2
    exit 1
else
    echo "Cloning OpenFlow into $TARGET_DIR ..."
    git clone "$REPO_URL" "$TARGET_DIR"
fi

cd "$TARGET_DIR"
exec ./scripts/setup "$@"
