/** Is this address on the install's own site? Anything else leaves the app window. */
export function isSameSite(address, origin) {
  try { return new URL(address).origin === origin; } catch { return false; }
}
