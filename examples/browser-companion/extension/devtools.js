// DevTools pages also run for unshared tabs. Only subscribe during this tab's grant.
const tab = chrome.devtools.inspectedWindow.tabId;
let listener;
let revision = 0;
async function sync() {
  const current = ++revision;
  const grant = await chrome.runtime.sendMessage({ action: "inspect", tab }).catch(() => null);
  if (current !== revision) return;
  if (listener) chrome.devtools.network.onRequestFinished.removeListener(listener);
  listener = undefined;
  if (!grant) return;
  listener = (entry) => {
    if (!(Date.parse(entry.startedDateTime) >= grant.start)) return;
    if (!entry.request.url.startsWith(grant.origin + "/")) return;
    const { method } = entry.request;
    const { status } = entry.response;
    const elapsed = Math.round(entry.time);
    // Never forward a HAR entry, path, headers, query, payload or response text.
    if (
      !["GET", "POST", "PUT", "PATCH", "HEAD", "DELETE", "OPTIONS"].includes(method) ||
      !Number.isInteger(status) ||
      !Number.isFinite(elapsed)
    )
      return;
    void chrome.runtime
      .sendMessage({ action: "response", tab, session: grant.session, method, status, elapsed })
      .catch(() => {});
  };
  chrome.devtools.network.onRequestFinished.addListener(listener);
}
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "inspectChanged") void sync();
});
void sync();
