// Runtime configuration for container/desktop deployments.
// Override by mounting this file or setting window.__POS_API_URL__ before load.
// Empty means "derive from the page origin" (browser) or localhost:4000 (Tauri).
window.__POS_API_URL__ = window.__POS_API_URL__ || "";
