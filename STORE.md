# Chrome Web Store listing — Omni Browser Agent

Copy-paste material for the Developer Dashboard. Limits: name ≤ 75 chars, summary ≤ 132 chars.

## Name (from `_locales/*/messages.json` → `extName`)
- **en:** Omni Browser Agent: AI Automation for Any Model  *(47)*
- **tr:** Omni Browser Agent: Her Modelle AI Tarayıcı Otomasyonu  *(54)*

Short name (toolbar): **Omni Agent**

## Summary (manifest `description`, `extDescription`)
- **en:** AI agent in your side panel: browse, click and fill forms with any model. Cloud APIs, local AI or MCP tools like Claude Code. *(125)*
- **tr:** Yan panelde AI ajanı: her modelle gezinir, tıklar, form doldurur. Bulut API, yerel AI ya da Claude Code gibi MCP araçlarıyla. *(125)*

## Detailed description (en)
Omni Browser Agent puts an AI agent in Chrome's side panel that can read pages, click, type, fill forms and work across tabs — with the model you choose.

**Bring any model**
• Cloud APIs: Anthropic Claude, OpenAI, Google Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, or any OpenAI/Anthropic-compatible endpoint.
• Local AI, no API key: use AI tools already installed on your computer (Claude Code, Codex CLI, Gemini CLI) with your own sign-in, or local model servers (Ollama, LM Studio).

**Connect your AI tools (MCP)**
A small open local bridge lets MCP-capable tools — Claude Code, Codex, Cursor, Antigravity, Gemini CLI, Claude Desktop — use your browser with the same tools. Name each browser profile and route tools to the right one.

**Built for trust**
• You see every action: a visible agent cursor, a highlighted page border and step-by-step tool cards.
• Permission modes: ask before risky actions (default), ask for every action, or run freely.
• Page content is treated as data, never as instructions. The agent will not enter passwords or payment details and stops at CAPTCHAs.
• API keys stay on your device. No analytics, no tracking.

Optional human-pace mode moves the pointer and types like a person, so you can follow along.

## Single purpose (dashboard field)
Let an AI model of the user's choice operate web pages in the user's browser on the user's request, from a side panel or from the user's own local AI tools.

## Permission justifications
| Permission | Why |
|---|---|
| `sidePanel` | The chat UI lives in Chrome's side panel. |
| `tabs` | List, open, switch and close tabs when the user asks the agent to work across tabs; show the active tab in the panel. |
| `activeTab` | Act on the page the user is looking at when invoked from the toolbar / context menu. |
| `scripting` | Read the page structure and text, and set form values, on pages the user asks the agent to work on. |
| `debugger` | Send real (trusted) mouse and keyboard input and read console messages for the tab the agent is working on. Attached only while the agent acts, detached after 2 minutes idle. |
| `storage`, `unlimitedStorage` | Keep settings, API keys and chat history locally on the device (never synced). |
| `alarms` | Keep the connection to the user's local bridge alive and reconnect. |
| `contextMenus` | "Ask Omni" / "Summarize with Omni" right-click entries. |
| Host `<all_urls>` | The user can ask the agent to work on any site; access is used only for the tab the user directs it to. |

**Remote code:** None. All code ships in the package. The optional local bridge is a separate open-source Node.js program the user runs themselves; it only talks to `127.0.0.1`.

## Data usage disclosures (dashboard checkboxes)
- Collected: **Website content** (only the page the user asks about), **User activity** (the agent's own actions in that tab) — sent **only** to the AI provider the user configured, to fulfil the request.
- Authentication information: API keys entered by the user, stored locally only.
- Not sold, not used for unrelated purposes, not used for credit decisions.
- Privacy policy URL: host `PRIVACY.md` (e.g. GitHub Pages) and paste the link.

## Assets still needed
- Screenshots 1280×800 (at least 1): panel with a task running, settings → Local AI, approval card.
- Small promo tile 440×280.
- Icon 128×128: `extension/icons/icon128.png` (already in the package).

## Notes on wording
- Avoid "Chrome" as part of the product name and avoid implying endorsement by Anthropic/Google/OpenAI ("inspired by Claude Code", "Chrome Extension API" in the title). Naming them as things it *works with* is fine.
- `debugger` + `<all_urls>` trigger an in-depth review; the justification table above answers the usual questions.
