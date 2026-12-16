export async function loadViews() {
  return fetch("/api/views");
}

export async function loadDynamicStatus() {
  return fetch("/api/dynamic/status");
}
