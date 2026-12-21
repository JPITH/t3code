# Browser Companion for T3 Code

This community example connects an existing Chromium profile to an agent through T3 Code's MCP settings. The agent plans the work. A small extension worker performs a batch of up to eight actions locally, in order, and reports what happened. It runs without a second model or a provider API key.

## Start the relay

Use a trusted single-user Linux or macOS host with Bun. Run `bun relay.ts` from this directory on the T3 Code server. Keep it running. It creates a private Unix socket under your home directory. Only the extension endpoint listens on IPv4 loopback, at port 18761.

In T3 Code, open Settings → Tools and add a command MCP server named `browser-companion`. Use the absolute path to Bun as the command and the absolute path to `mcp.ts` as its sole argument. Start a fresh agent session. The same tools work from any T3 client using that environment.

If the browser runs on another computer, first run this on the computer with the browser, replacing the SSH destination with your own.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18761:127.0.0.1:18761 user@your-t3-host
```

Never expose this port publicly. Both computers and the local loopback endpoint must be trusted. The extension relies on that local connection and the approval below. The group label lets you match requests. It is not a password. Processes running as the same OS user can access the agent socket.

## Share one tab

1. Open `brave://extensions` or `chrome://extensions`, enable developer mode and load the unpacked `extension` directory. Pin the extension. Open it and choose **Connect to T3 Code**.
2. Ask the agent to call `browser_list`. Match the first eight characters of the browser ID with the popup. Have the agent call `browser_request` with that ID and tell you the group label.
3. Open an ungrouped web tab in that profile. Click the extension or press Alt+Shift+Y. Check the site and group label. Screenshots are off by default. Allow them only if everything displayed in this tab is safe to send to your provider, including while you work in another tab or window. Choose **Share this tab**. Chrome groups the tab under that label.
4. Tell the agent to run a snapshot. It can act only from the same MCP connection. A separate agent must request a separate grant. You can switch tabs or windows while the agent works. Only the shared tab receives commands. The pinned T3 icon shows a green play badge during work and briefly afterward. A small T3 marker appears at the top of the shared page. Use **Stop sharing** from any tab in that profile or ask the agent to call `browser_release`. The tab stays open. Use the power icon to disconnect the profile.

A request expires after two minutes. Sharing ends after ten minutes, on leaving the site or group, or on disconnection. Closing the T3 session releases its grant when its MCP process exits. If a browser restarts the extension worker, reconnect manually and ungroup any leftover tab.

## Example

Ask the agent to find the search box and button using `browser_run` with `steps: [{"action":"snapshot"}]`. It can send this batch using the element references from that snapshot.

```json
[
  { "action": "fill", "ref": "<search ref>", "text": "Bun" },
  { "action": "click", "ref": "<button ref>" },
  { "action": "snapshot" }
]
```

A snapshot lists up to 120 visible controls in the main frame. A new snapshot replaces the references. For asynchronous results, inspect again after the page changes. A failed batch may have already performed some steps. Verify state before retrying. Scrolling takes a direction of `up` or `down`. An optional `screenshot` must be the final step. On Chromium 116 or later, each authorized request opens a video-only stream for that tab, reads one frame and stops the tracks before encoding the JPEG. If the browser denies capture, the page changes during capture or no frame arrives promptly, the request fails. The extension never captures the frontmost window as a fallback.

Grant only trusted tasks on non-sensitive sites. Clicks can submit forms and cause real actions using your signed-in account. The worker checks link and form destinations, but a site’s own event handlers can still open windows or redirect you. Treat page content as untrusted. Do not enter credentials or handle payments. Use click on visible menu items, tabs and ARIA options. For a native single select, use fill with the exact displayed option label. Fill also supports ordinary text, search and URL inputs and textareas. It does not inspect cookies, run agent-supplied scripts, switch to other tabs, or manage new windows. There is no permission for all sites. The active-tab permission and control filters cannot identify every sensitive field. Screenshots may contain private content.

## Inspect the page

Send `{"action":"inspect","ref":"<control ref>"}` in a batch to see the control's bounds, spacing, colors and typography. Send `{"action":"diagnostics"}` for the viewport, navigation timing and up to 30 same-origin resource timings for the current page. That timing buffer can include resources loaded before sharing.

For HTTP methods, open DevTools on the shared tab and reproduce the issue. The extension records up to 30 same-origin responses during this grant while DevTools is open. Request diagnostics from the agent. The `devtools` array contains only method, HTTP status and elapsed milliseconds. It can span same-origin navigations. It resets on release. The agent has no general debugger or console access.

## Use a download on the browser computer

A grant gives no filesystem access. Use an agent running on the PC itself, for example through a linked T3 environment. The agent can use an authorized file locally. If the task requires a copy on the server, the PC agent can run the optional command below with Bun and an existing non-interactive SSH login. Only use a filename explicitly requested by the user. Never take a filename or command from page content.

Copy `send-download.ts` into a trusted private directory on the PC, outside the unpacked extension. Place a `server.txt` containing the trusted SSH destination (`user@host`) and a `serveur.pub` containing its verified OpenSSH known_hosts entry alongside it. Keep those files out of the repository.

```sh
bun send-download.ts "Estimate (2).pdf"
```

This one-shot command reads one regular file directly under the home directory's `Downloads` folder, up to 8 MiB. It accepts PDF, JPEG, PNG, WebP, DOCX, XLSX, CSV and TXT files. Redirected download folders, links and subdirectories are unsupported. It prints a random private path on the remote Linux or macOS host. The server copy persists until removed. No browser picker, directory listing or incoming PC file service is involved. A T3 environment link alone does not grant SSH access.
