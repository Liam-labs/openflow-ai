/**
 * Windows-native path conversion utilities.
 * Pure string functions — NO Node.js imports. Safe for client AND server bundles.
 * Sprint 76: split from wsl-path.ts so path-parser.ts can import without
 * pulling in child_process for the browser bundle.
 */

/**
 * Convert a Windows-native path (UNC, WSL-URL, or drive-letter) to its
 * Linux equivalent. Returns null if the input doesn't match any known
 * Windows path format.
 *
 * UNC:   \\wsl$\Ubuntu-22.04\home\<user>\foo  →  ~/foo
 * UNC:   \\wsl.localhost\Ubuntu-22.04\home\<user>\foo  →  ~/foo
 * WSL:   //wsl.localhost/Ubuntu-22.04~/foo   →  ~/foo
 * Drive: C:\Users\<user>\foo  →  /mnt/c/Users/<windows-user>/foo
 */
export function windowsToLinux(winPath: string): string | null {
  // UNC path: \\wsl$\<distro>\<rest> or \\wsl.localhost\<distro>\<rest>
  const uncMatch = winPath.match(
    /^\\\\wsl(?:\$\\|\.localhost\\)([^\\]+)\\(.+)$/,
  );
  if (uncMatch) {
    const rest = uncMatch[2].replace(/\\/g, '/');
    return '/' + rest;
  }

  // WSL URL-style: //wsl.localhost/<distro>/<rest>
  const wslMatch = winPath.match(/^\/\/wsl\.localhost\/([^/]+)\/(.+)$/);
  if (wslMatch) {
    return '/' + wslMatch[2];
  }

  // Windows drive-letter: C:\...  →  /mnt/c/...
  const driveMatch = winPath.match(/^([A-Za-z]):\\(.+)$/);
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase();
    const rest = driveMatch[2].replace(/\\/g, '/');
    return `/mnt/${drive}/${rest}`;
  }

  return null;
}

/**
 * Convert a `file://` URL to a Linux path.
 * Supports:
 *  - `file:///home/user/foo.md` (+ optional `#L10-L20` fragment or `?query`)
 *  - `file://localhost/home/user/foo.md`
 *  - `file:///M:/Folder/file.md` (Windows drive letter → `/mnt/m/Folder/file.md`)
 *  - `file://wsl.localhost/Ubuntu/home/user/foo.md` or `file://wsl$/Ubuntu/home/user/foo.md`
 *  - Percent-encoded characters (`%20` → space)
 */
export function fileUrlToLinuxPath(input: string): string | null {
  if (!/^file:\/\//i.test(input)) return null;

  // Strip scheme and optional #fragment / ?query
  const withoutScheme = input.slice('file://'.length).split(/[?#]/, 1)[0];
  if (!withoutScheme) return null;

  let decoded = withoutScheme;
  if (decoded.includes('%')) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return null;
    }
  }
  if (!decoded || decoded.includes('\0')) return null;

  // file://localhost/home/... → /home/...
  let rest = decoded;
  if (/^localhost\//i.test(rest)) {
    rest = rest.slice('localhost'.length);
  }

  // file://wsl.localhost/<distro>/<path> or file://wsl$/<distro>/<path>
  const wslHostMatch = rest.match(/^wsl(?:\$|\.localhost)\/[^/]+(\/.+)$/i);
  if (wslHostMatch) {
    return wslHostMatch[1].replace(/\\/g, '/');
  }

  // file:///C:/Users/... or file:///M:/Project/...
  const winDriveMatch = rest.match(/^\/([A-Za-z]):[\\/](.*)$/);
  if (winDriveMatch) {
    const drive = winDriveMatch[1].toLowerCase();
    const tail = winDriveMatch[2].replace(/\\/g, '/');
    return tail ? `/mnt/${drive}/${tail}` : `/mnt/${drive}`;
  }

  // Standard POSIX file:///home/...
  if (rest.startsWith('/')) {
    return rest;
  }

  return null;
}

/**
 * Convert a Markdown link destination into a Linux filesystem path when it
 * points to a local file or folder (`/path`, `file://...`, or Windows path).
 * Returns null for web URLs, `artifact:` links, `/api/collab/images/` attachments,
 * and unsupported schemes like `javascript:`.
 */
export function markdownTargetToLinuxPath(target: string): string | null {
  if (!target || target.startsWith('/api/collab/images/')) return null;

  if (/^file:\/\//i.test(target)) {
    return fileUrlToLinuxPath(target);
  }

  const winLinux = windowsToLinux(target);
  if (winLinux) return winLinux;

  if (target.startsWith('/')) {
    const clean = target.split(/[?#]/, 1)[0];
    if (!clean) return null;
    if (clean.includes('%')) {
      try {
        return decodeURIComponent(clean);
      } catch {
        return clean;
      }
    }
    return clean;
  }

  return null;
}
