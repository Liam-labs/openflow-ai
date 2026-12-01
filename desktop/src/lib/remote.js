/** The shell the app runs on the VPS. Each script starts with a marker line that names it. */
const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/** Adds the app's public key once. */
export function addKeyScript(publicKey) {
  const key = publicKey.trim();
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( [A-Za-z0-9@._-]+)?$/.test(key)) throw new Error('Not a public key the app made.');
  return `# openflow:add-key
set -eu
umask 077
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
touch "$HOME/.ssh/authorized_keys"
chmod 600 "$HOME/.ssh/authorized_keys"
if ! grep -qxF ${quote(key)} "$HOME/.ssh/authorized_keys"; then
  [ -z "$(tail -c1 "$HOME/.ssh/authorized_keys")" ] || echo >> "$HOME/.ssh/authorized_keys"
  printf '%s\\n' ${quote(key)} >> "$HOME/.ssh/authorized_keys"
fi
`;
}

/**
 * Turns password login off. sshd keeps the first value it reads, so the file is named 00- to come before a provider's
 * own file. If sshd rejects the settings or still reports password login as on, the file is removed again.
 */
export const DISABLE_PASSWORD_SCRIPT = `# openflow:disable-password
set -eu
PATH="$PATH:/usr/sbin:/sbin"
dir="\${OPENFLOW_SSHD_DIR:-/etc/ssh/sshd_config.d}"
file="$dir/00-openflow.conf"
mkdir -p "$dir"
printf '%s\\n' '# Added by OpenFlow Desktop after a key login worked.' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'PermitRootLogin prohibit-password' > "$file"
undo() { rm -f "$file"; }
if ! sshd -t; then undo; echo 'sshd rejected the new settings' >&2; exit 1; fi
effective="$(sshd -T)"
if ! printf '%s\\n' "$effective" | grep -qix 'passwordauthentication no'; then undo; echo 'sshd still allows passwords with the new settings' >&2; exit 1; fi
systemctl reload ssh 2>/dev/null || systemctl reload sshd || { undo; echo 'sshd could not be reloaded' >&2; exit 1; }
`;

export const RESTORE_PASSWORD_SCRIPT = `# openflow:restore-password
set -eu
rm -f "\${OPENFLOW_SSHD_DIR:-/etc/ssh/sshd_config.d}/00-openflow.conf"
systemctl reload ssh 2>/dev/null || systemctl reload sshd
`;

/** `openflow` is the name the server installer gives the container. */
export const SETUP_CODE_SCRIPT = `# openflow:setup-code
set -eu
docker exec openflow python3 scripts/setup-code.py </dev/null
`;

export const INSTALL_URL = 'https://raw.githubusercontent.com/Liam-labs/openflow-ai/main/install.sh';

/** Downloads the installer to a private temporary file first, so a cut-off download is never run. */
export function installScript(url = INSTALL_URL) {
  return `# openflow:install
set -eu
# Everything, errors too, goes into one stream, so the app can show the line that explains a failure.
exec 2>&1
if ! command -v curl >/dev/null 2>&1; then apt-get -o DPkg::Lock::Timeout=300 update -y </dev/null && apt-get -o DPkg::Lock::Timeout=300 install -y curl ca-certificates </dev/null; fi
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
curl -fsSL ${quote(url)} -o "$tmp"
sh "$tmp" --server </dev/null
`;
}
