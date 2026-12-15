# Privacy Policy — Omni Browser Agent

_Last updated: 15 December 2026_

Omni Browser Agent ("the extension") lets AI apps that you run yourself — for example Antigravity, Claude Code, Cursor or Codex — operate web pages in your Chrome at your request. They connect to the extension through a small bridge program that runs on your own computer.

## What the extension handles
- **Page content and actions.** When your AI app gives the agent a task, the extension reads the tabs the agent works on (text, page structure, and screenshots) and performs the clicks and typing the task needs.
- **Your activity in the agent's tab.** While an agent works, the extension notices when you scroll, click or type in that tab and tells the agent that it happened, so it does not act on an old view. The characters you type are never passed on.
- **Messages you send to the agent** from the side panel or with "Send to the agent" (selected text), and the progress messages the agent sends you.
- **Browser data on request.** Bookmarks, history, downloads, recently closed tabs, most visited sites and cookies are read or changed only when your AI app calls the matching tool for your request.
- **Settings:** browser name, language, display options, and the bridge address and token.

## Where data goes
- Everything above is sent **only to the bridge on your own computer** (`127.0.0.1`) and from there to the AI app you connected, solely to complete your request. That app, and the model provider it uses, handle what they receive under their own privacy policies.
- Nothing is sent to the extension's developer. The extension contains **no analytics, tracking or advertising**.

## Storage
- Settings and the names of recent tasks are stored in `chrome.storage.local` on your device; the current agents' state is kept in `chrome.storage.session` and is cleared when Chrome closes. Nothing is synced to your Google account.
- Earlier versions had a built-in chat and could store API keys and chat history in the same local storage. Current versions no longer use them; they stay on your device and are removed when you uninstall the extension.
- Uninstalling the extension removes all of its stored data.

## What the extension does not do
- It does not sell or share your data with anyone other than the AI app you connect.
- It does not use your data for advertising, creditworthiness or any purpose unrelated to your requests.
- It does not solve CAPTCHAs. At sign-in pages, one-time codes and CAPTCHAs the agent stops and asks you to finish the step yourself.

## Contact
Questions: open an issue in the project repository, or contact the publisher via the Chrome Web Store listing.
