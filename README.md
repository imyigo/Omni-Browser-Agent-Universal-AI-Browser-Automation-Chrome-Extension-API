# Omni Browser Agent

**Let any AI agent use your real Chrome — and your desktop — over MCP.** Antigravity, Claude Code, Codex, Cursor, Gemini CLI, Claude Desktop or any MCP client can read pages, click, type, fill forms and work across tabs in the Chrome you are signed in to. You watch it work and stay in control from Chrome's side panel.

- **One-click connection, no API keys:** the side panel finds the AI apps on your computer and adds Omni to their MCP config with one click.
- **You see what it does:** the agent's own mouse pointer moves on the page, its tabs sit in a tab group with its name, and the side panel shows its working tab, its live messages and its plan.
- **Use the same tab while it works:** scroll, click or type; Omni tells the agent what you changed, so it re-checks instead of acting on an outdated view.
- **Desktop too:** desktop screenshot, mouse, keyboard and window tools (Windows and macOS). A simple **HTTP API** is included for everything else.

No build step, no dependencies: the extension is plain JavaScript (Manifest V3), the bridge is plain Node.js (≥ 22). UI in English and Turkish.

🇹🇷 [Türkçe README](README.tr.md)

```
omni-agent/
├── extension/            Chrome extension
│   ├── sidepanel.*       Control hub: app connections, live agent activity, settings
│   ├── background.js     Tool executor + bridge client
│   ├── _locales/         Store name/description (en, tr)
│   └── lib/
│       ├── tool-defs.js  The 33 browser tools (shared with the bridge)
│       ├── tools.js      Tool implementations (trusted input, ref-based page tree, screen watch, agent pointer, tab groups)
│       └── i18n.js, storage.js, installer.js, …
├── mcp/server.js         Bridge: MCP server + local broker + HTTP API
├── mcp/desktop.js        Desktop screenshot, mouse, keyboard and windows (Windows, macOS)
├── mcp/local-agents.js   Finds AI apps on this computer and writes their MCP config
└── tests/                End-to-end tests (isolated headless Chrome + mock servers)
```

## 1. Install the extension
```bash
git clone https://github.com/imyigo/Omni-Browser-Agent-Universal-AI-Browser-Automation-Chrome-Extension-API.git omni-agent
```
- **From source:** open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and pick the `omni-agent/extension` folder.
- **Chrome Web Store:** coming soon.

Open the panel with the toolbar icon or **Alt+Shift+A**.

### The side panel
- **Local AI apps (MCP):** **Scan** lists the AI apps on this computer; **Connect** adds `omni-browser` to that app's MCP config (click again to remove it). Scanning needs the bridge (below); the panel offers its installer.
- **Live activity:** while an agent works, the panel shows who is working, its steps, its messages (`update_user`) and its plan, with **Pause**, **Stop** and a message box. The **working tab** card shows the tab it acts in (title, site, whether it is the tab you are looking at) with a **Go to tab** button, and its other tabs as chips.
- **Right-click → Send to the agent:** select text on a page and send it to the agent working in Chrome, as if you had typed it in the message box.
- **Connected browsers** and **Settings** (browser name, language, pointer, screenshots after each action, human pace, background work, tab groups).

## 2. Run the bridge
The bridge starts by itself when an AI app connected over MCP starts. To run it on its own:
```bash
node omni-agent/mcp/server.js
```
Without a clone: `npx -y github:imyigo/Omni-Browser-Agent-Universal-AI-Browser-Automation-Chrome-Extension-API` (the package is not on the npm registry, so `npx omni-browser-agent` does not work). The panel's **Download installer** sets the bridge up as a background service that starts with your computer.

The panel connects automatically — the dot in the header turns green and the toolbar badge shows **MCP**. Commands (run in the `omni-agent` folder):

| Command | What it does |
|---|---|
| `node mcp/server.js agents` | List AI apps found on this computer |
| `node mcp/server.js trust <extension-id>` | Pair a Chrome Web Store install without a token (the id is shown at the bottom of Settings) |
| `node mcp/server.js token` | Token for remote browsers and the HTTP API |
| `node mcp/server.js reload` | Reload the extension in connected browsers |
| `node mcp/server.js install [extension-id]` / `uninstall` | Install or remove the background service (it runs this folder's bridge) |

An unpacked extension loaded from this repository is recognised automatically (by its id and `chrome-extension://` origin) — no token needed on the same computer.

### Router: name your browsers
Settings → **This browser · Router**: give each Chrome profile a name (e.g. `Office • work profile`). All browsers connected to the bridge are listed. Over MCP, `browsers_list` shows their names and `browser_select` accepts a name (`"office"`).

### Works in the background, in its own tab group
- Each agent works in **its own working tab**: the tab that was active at its first call, or the tab it names. Tabs it opens join the same group, in the background.
- You can switch to other tabs and keep working. Clicks, typing and screenshots go to the agent's tab through the debugger; your tab is never brought forward or taken over.
- **One stable group per agent**, named and coloured after it: `Antigravity · working`, `Antigravity · needs you` (yellow: a login or CAPTCHA is waiting for you), `Antigravity · paused`. Each agent gets its own group and colour, so two agents never share a group.
- **Between tasks it stays put:** after 2 minutes without calls the group shows just the agent's name, without the border and pointer. The next call continues in the same tab and group instead of opening new ones. The run ends after 30 minutes without calls.
- **Restarts keep the tabs:** if the MCP server process restarts (for example, you reload the agent), the new process takes over the same tab, group and other tabs.
- **Your choices win:** if you rename the group, Omni keeps your name; if you ungroup a tab, Omni does not group it again.
- Both can be turned off in Settings (*Keep working in its own tab…*, *Put each task's tabs into its own … tab group*).

### Several tabs at once
- `tabs_create` opens a tab in the agent's group (in the background by default) and makes it the working tab; earlier tabs stay the agent's.
- Any tool accepts `tabId` to act on one of the agent's tabs without switching; `tabs_switch` changes the working tab. Refs, screenshots and screen watch are kept per tab.
- `tabs_list` marks the working tab (`>`), the agent's other tabs (`+`) and the tab you are looking at (`*`).
- Several agents can work at the same time, each in its own group; the panel shows a pill per agent.

### The agent's mouse pointer
- A **white mouse pointer** with the agent's name moves along a curved path to every target, then presses, and you see it on every action: clicks, hovers, typing, scrolling, dragging, and reading steps. It changes shape like a real pointer: an arrow, a hand over links and buttons, an I-beam over text fields, a grabbing hand while dragging.
- The page gets **real mouse events along the same path**, so hover menus and tooltips react as they do for you, and the pointer ends exactly where the click lands.
- It stays where the agent last acted, also after a page load, and it is drawn in the agent's screenshots so the agent knows where its pointer is (the agent is told it is not part of the page).
- **Human pace** (on by default): curved pointer paths, a short press on clicks, letter-by-letter typing (texts over 600 characters are typed at once), notch-by-notch scrolling.
- The pointer and the page border can be turned off in Settings.

### Logins and CAPTCHAs: handed over to you
- Omni does **not** solve CAPTCHAs ("I'm not a robot"), enter passwords or one-time codes, or try to get around bot protection. When the agent reaches one, it stops and hands over: the group turns yellow (`Antigravity · needs you`), the tab shows *Waiting for you · CAPTCHA*, and the side panel says what to do.
- You solve it in the tab. With `wait_for_handoff`, the agent continues by itself as soon as the check is gone; you can also press **Done / Resume** in the panel or on the page.

## 3. Connect external AI tools (MCP)
The easiest way: side panel → **Local AI apps** → **Connect** next to the app. By hand, point the app at `mcp/server.js` in your `omni-agent` folder (use its full path):

**Claude Code**
```bash
claude mcp add omni-browser -- node /path/to/omni-agent/mcp/server.js
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.omni-browser]
command = "node"
args = ["/path/to/omni-agent/mcp/server.js"]
```

**Cursor / Claude Desktop / Antigravity / Gemini CLI / Windsurf** (`mcpServers` JSON; Antigravity: `~/.gemini/antigravity/mcp_config.json`)
```json
{
  "mcpServers": {
    "omni-browser": { "command": "node", "args": ["/path/to/omni-agent/mcp/server.js"] }
  }
}
```

- **Several tools at once:** the first process takes `127.0.0.1:17333` and becomes the broker; others relay through it. If it exits, another takes over.
- **Several browsers/profiles:** each connects under its own name; `browsers_list` / `browser_select` choose. By default the most recently used browser is picked.

### HTTP API
```bash
node mcp/server.js &              # keep the bridge running
TOKEN=$(node mcp/server.js token)
curl -X POST http://127.0.0.1:17333/call -H "Authorization: Bearer $TOKEN" \
  -H "content-type: application/json" -d '{"name":"get_page_text","input":{}}'
```
Endpoints: `GET /health`, `GET /tools`, `GET /browsers`, `GET /agents`, `POST /call {name, input, browserId?}` (`browserId` may also be a browser name), `POST /reload-extension`.

### Security
- The bridge listens on `127.0.0.1` only. HTTP requests and other MCP processes need the token; the extension connection is accepted without a token only for trusted extension ids. Requests carrying a web (`http/https`) `Origin` are rejected, so websites cannot reach your bridge.
- For a browser on another machine, prefer an SSH tunnel: `ssh -L 17333:127.0.0.1:17333 server`. If you must, `OMNI_HOST=0.0.0.0` exposes it; the token is then the only protection.
- Environment: `OMNI_PORT` (17333), `OMNI_HOST`, `OMNI_TOKEN`, `OMNI_CALL_TIMEOUT_MS`.

## Updating
```bash
cd omni-agent
git pull
```
Then:
1. **Reload the extension:** `chrome://extensions` → the reload button on Omni Browser Agent (or `node mcp/server.js reload` while the bridge is running). Update the folder in place: Chrome derives an unpacked extension's id from its folder, so loading a copy from another folder starts over with new settings.
2. **Restart the bridge:** restart the `omni-browser` MCP server in your AI app (or restart the app). If you installed the background service, run `node mcp/server.js install` again; on Windows, first end the old `node … server.js` process (Task Manager), because the old bridge keeps the port until it exits.
3. **Check:** `curl -s http://127.0.0.1:17333/health` shows the bridge `version`; the `browsers_list` tool and the panel's browser list show the extension version. Both should match `extension/manifest.json`.

If your AI app's MCP config runs `npx …` or a copy in `~/.omni-browser-agent/runtime`, change it to `node /path/to/omni-agent/mcp/server.js`; otherwise the app keeps starting the old bridge.

## Tools
Page: `read_page`, `find`, `get_page_text`, `screenshot`, `click`, `type`, `key`, `form_input`, `scroll`, `hover`, `drag`, `upload_file`, `dismiss_popups`, `dialog`, `navigate`, `wait`, `javascript`, `read_console`, `read_network`.
Tabs and Chrome: `tabs_list`, `tabs_create`, `tabs_switch`, `tabs_close`, `tab_manage`, `tab_groups`, `windows`, `bookmarks`, `history`, `downloads`, `sessions`, `cookies`.
Talking to you: `update_user`, `notify`, `agent_status`, `wait_for_handoff`. Over MCP also `browsers_list`, `browser_select` and the 5 desktop tools (`desktop_screenshot`, `desktop_mouse`, `desktop_type`, `desktop_key`, `desktop_windows`).

### Screen watch and live updates
- **Screen watch:** you can keep scrolling, clicking and typing in the agent's tab. Before every step Omni checks what changed since the agent's previous step and tells the agent (`[SCREEN WATCH]`: what you did, the new scroll position, URL changes, and what its previous step was), so it re-checks instead of acting on an outdated view. Typed characters are never recorded, only that typing happened.
- **No clicks on outdated screenshots:** a click/hover/drag by coordinate whose screenshot no longer matches the scroll position is refused (`[STALE COORDINATES]`) and a fresh screenshot is returned, so the agent picks the target again instead of hitting the wrong element.
- **Sees every result:** after each click, typing, key press, scroll or navigation a screenshot is attached to the result automatically (Settings → *Send a screenshot to the agent after every click…*). If the screen did not change at all, the image is not sent again.
- **Says what changed:** `[PAGE CHANGE]` lists what an action did: new text (for example *"Added to cart: 3 items"*), a dialog that opened or closed, a new tab, a download, a changed form value, a new URL or title, and the changed screen area. Slow pages get up to 1.5 s to react. `[NO VISIBLE CHANGE]` means the action did nothing (checked in the page and in the screenshot), so the agent does not carry on as if it worked. Canvas, video and iframe content is compared by image, so drawing on a canvas is not mistaken for a no-op.
- **Numbered screenshots:** clickable elements are outlined in pink with their ref label (`e12`), with a list of the labels under the image. The agent clicks by label instead of guessing pixel coordinates, and labels keep working after scrolling.
- **Clicks that stay on target:** if the page moves while the pointer is on its way (for example, you scroll), the click re-aims at the element. If the page re-rendered and an old ref is gone, the agent is told which new ref is the same element. Typing without a ref is held back when you moved the keyboard focus meanwhile, so text never lands in the wrong field.
- **Smart waiting:** `wait` can wait for a text to appear (`until_text`), disappear (`until_text_gone`) or for the URL (`until_url`) instead of sleeping a fixed time.
- **Live updates and plan:** MCP clients (Antigravity, Cursor, Claude Code…) are told to narrate each step in their chat. `update_user(message, plan)` shows progress messages instantly in the side panel and on the working tab, and keeps a checklist of the task (✓ done, ▶ now, ○ next) that the side panel shows and `agent_status` returns, so long tasks do not lose track.
- **Your messages come first:** when you send a note from the side panel or the tab, the agent's next action is held back until it has read it (`[ACTION NOT PERFORMED — NEW MESSAGE FROM THE USER]`). Reading tools still run.

`read_page` and `find` give every element a stable ref (e.g. `e12`); clicks and typing use refs and are **real (trusted) mouse and keyboard events** via `chrome.debugger`. While the agent works on a tab Chrome shows its "is debugging this browser" bar. The bar stays while an agent is bound to the tab (so the page does not jump up and down) and goes away 15 minutes after its last action, or 2 minutes after its run ends.

## Store and packaging
- Listing text, permission justifications, data disclosure: [STORE.md](STORE.md)
- Privacy policy: [PRIVACY.md](PRIVACY.md)
- Upload package: `npm run pack:extension` → `dist/omni-browser-agent-<version>.zip`
- Name and summary: `extension/_locales/{en,tr}/messages.json`

## Tests
```bash
node tests/mcp-compat.js     # MCP protocol, broker/relay, client profiles
node tests/screen-watch.js   # screen watch, stale coordinates, change detection
node tests/workspace.js      # pointer, stable tab groups, multi-tab, CAPTCHA handoff
node tests/e2e.js            # tools end to end, MCP stdio, HTTP API, panel, language switch
```
They run on their own port (17399) and never touch your real bridge or Chrome. Each starts an isolated headless Chrome, loads the extension and starts the mock pages itself. Set `CHROME=/path/to/chrome` to choose the browser, and `HEADFUL=1` for a real windowed Chrome in `e2e.js` (on Linux: `HEADFUL=1 xvfb-run -a node tests/e2e.js`).

## Known limits
- Protected pages (`chrome://`, the Chrome Web Store) cannot be controlled by extensions; the agent says so.
- Chrome shows its "is debugging this browser" bar while an agent works on a tab.
- Desktop tools work on Windows and macOS; on Linux they report that they are not supported.
- Whether an agent narrates each step in its own chat depends on the agent; the side panel always shows its `update_user` messages and steps.

## License
Code: [Apache License 2.0](LICENSE). The "Omni Browser Agent" name and logo are not covered by the license (see [NOTICE](NOTICE)); forks and redistributions must use a different name and icon.
