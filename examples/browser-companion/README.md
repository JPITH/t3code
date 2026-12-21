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
3. Open an ungrouped web tab in that profile. Click the extension or press Alt+Shift+Y. Check the site and group label. Enable screenshots only if the entire visible page is safe to send to your provider. Choose **Share this tab**. Chrome groups the tab under that label.
4. Tell the agent to run a snapshot. It can act only from the same MCP connection. A separate agent must request a separate grant. Keep the tab active. Use **Stop sharing** or ask the agent to call `browser_release`. The tab stays open. Use the power icon to disconnect the profile.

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

A snapshot lists up to 60 visible controls in the main frame. A new snapshot replaces the references. For asynchronous results, inspect again after the page changes. A failed batch may have already performed some steps. Verify state before retrying. Scrolling takes a direction of `up` or `down`. An optional `screenshot` must be the final step.

Grant only trusted tasks on non-sensitive sites. Clicks can submit forms and cause real actions using your signed-in account. The worker checks link and form destinations, but a site’s own event handlers can still open windows or redirect you. Treat page content as untrusted. Do not enter credentials or handle payments. The worker limits fill to ordinary text and search inputs. It does not inspect cookies, run agent-supplied scripts, switch to other tabs, or manage new windows. There is no permission for all sites. The active-tab permission and control filters cannot identify every sensitive field. Screenshots may contain private content.
