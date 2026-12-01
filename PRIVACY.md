# Privacy Policy — Omni Browser Agent

_Last updated: 1 December 2026_

Omni Browser Agent ("the extension") is an AI agent for Chrome that operates web pages at your request using an AI model you choose.

## What the extension handles
- **Page content and actions.** When you give the agent a task, it reads the content of the tab it works on (text, page structure, and screenshots when needed) and performs the clicks and typing needed for your task.
- **Your messages** to the agent and the agent's replies.
- **Settings and API keys** you enter.

## Where data goes
- Page content, screenshots and your messages are sent **only to the AI provider you configured** (for example Anthropic, OpenAI, Google, OpenRouter, or a local model/AI tool on your own computer), solely to complete your request. That provider's own privacy policy applies to what it receives.
- If you enable the local bridge, the extension talks to a program running on your own computer at `127.0.0.1`. Tools you connect to that bridge (for example Claude Code or Cursor) can use the browser the same way the side panel can.
- Nothing is sent to the extension's developer. The extension contains **no analytics, tracking or advertising**.

## Storage
- Settings, API keys and chat history are stored in `chrome.storage.local` on your device. They are not synced to your Google account. You can delete chat history in Settings → Data, or remove everything by uninstalling the extension.

## What the extension does not do
- It does not sell or share your data with third parties other than the AI provider you choose.
- It does not use your data for advertising, creditworthiness or any purpose unrelated to your requests.
- It does not enter passwords or payment details and does not bypass CAPTCHAs.

## Contact
Questions: open an issue in the project repository, or contact the publisher via the Chrome Web Store listing.
