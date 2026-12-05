// The product's display name. The public repo ships this file; the project it was built from ships its own.
export const PRODUCT_NAME = 'OpenFlow';
// The full name used on the repo page, in the package description and in legal notices.
export const PRODUCT_FULL_NAME = 'OpenFlow AI';
// How the Systems "MCP" page is named. Each product keeps its own values here, so the shared sidebar, labels and page only read them:
// a product with an MCP gateway says so, one without it just lists MCP servers.
export const MCP_PAGE_NAME = 'MCP servers';
export const MCP_PAGE_HEADING = `${PRODUCT_NAME} MCP servers`;
export const MCP_PAGE_SUB = 'The MCP servers your agents can use, with their connection status. Manage them here.';
// Optional Systems sidebar items that only apply to builds with those features configured.
// DevFlow sets these true in its own brand file; OpenFlow hides them for fresh installs.
export const SHOW_PA_SYSTEM = false;
export const SHOW_ANDROID_STUDIO = false;
