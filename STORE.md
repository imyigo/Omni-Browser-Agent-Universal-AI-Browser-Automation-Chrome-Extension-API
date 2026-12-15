# Chrome Web Store listing — Omni Browser Agent

Copy-paste material for the Developer Dashboard. Limits: name ≤ 75 chars, summary ≤ 132 chars.

## Name (from `_locales/*/messages.json` → `extName`)
- **en:** Omni Browser Agent: AI Automation for Any Model  *(47)*
- **tr:** Omni Browser Agent: Her Modelle AI Tarayıcı Otomasyonu  *(54)*

Short name (toolbar): **Omni Agent**

## Summary (manifest `description`, `extDescription`)
- **en:** Let AI apps like Antigravity, Claude Code and Cursor use your real Chrome over MCP. You see every step and stay in control. *(123)*
- **tr:** Antigravity, Claude Code, Cursor gibi AI uygulamaları gerçek Chrome'unu MCP ile kullansın; her adımı görürsün, kontrol sende. *(125)*

## Detailed description (en)
Omni Browser Agent lets the AI apps you already use — Antigravity, Claude Code, Codex, Cursor, Gemini CLI, Claude Desktop and any other MCP client — work in your real Chrome: read pages, click, type, fill forms and work across tabs, with your own sign-ins.

**Connect in one click**
A small open-source bridge runs on your computer (127.0.0.1 only). The side panel finds apps such as Antigravity, Cursor, Windsurf, VS Code and Claude Desktop and adds Omni to their MCP settings with one click; command-line tools such as Claude Code, Codex and Gemini CLI need one command. Name each Chrome profile and send work to the right one.

**Watch it work, step by step**
• A pointer carrying the agent's name moves to every target before it clicks, so you can follow each action.
• Each agent works in its own labelled tab group; the colour shows whether it is working, waiting for you or done.
• The side panel shows which tab the agent is on, every step it takes, and the short progress messages it sends you.

**Stay in control**
• Write to the agent from the panel, or select text on a page and choose "Send to the agent". It reads your message before its next action.
• Pause or stop any agent at any time.
• If you scroll, click or type in the agent's tab while it works, the agent is told, so it checks the page again instead of acting on an old view. What you type is never passed on.
• At sign-in pages, one-time codes and CAPTCHAs the agent stops and asks you to finish; it continues once you are done.

**Built for trust**
• Page content is treated as data, never as instructions.
• No analytics, no tracking, nothing sent to the developer.

## Detailed description (tr)
Omni Browser Agent, zaten kullandığın AI uygulamalarının (Antigravity, Claude Code, Codex, Cursor, Gemini CLI, Claude Desktop ve diğer MCP istemcileri) gerçek Chrome'unda, kendi oturumlarınla çalışmasını sağlar: sayfaları okur, tıklar, yazar, form doldurur, sekmeler arasında çalışır.

**Tek tıkla bağla**
Bilgisayarında küçük, açık kaynak bir köprü çalışır (sadece 127.0.0.1). Yan panel Antigravity, Cursor, Windsurf, VS Code ve Claude Desktop gibi uygulamaları bulur ve Omni'yi tek tıkla onların MCP ayarlarına ekler; Claude Code, Codex ve Gemini CLI gibi komut satırı araçları için tek bir komut yeter. Her Chrome profiline ad ver, işi doğru profile gönder.

**Adım adım izle**
• Ajanın adını taşıyan imleç her tıklamadan önce hedefe gider; her işlemi takip edebilirsin.
• Her ajan kendi adlı sekme grubunda çalışır; renk çalışıyor mu, seni mi bekliyor, bitti mi gösterir.
• Yan panel ajanın hangi sekmede olduğunu, attığı her adımı ve sana gönderdiği kısa mesajları gösterir.

**Kontrol sende**
• Panelden ajana yaz ya da sayfada bir metin seçip "Ajana gönder"e tıkla. Ajan mesajını bir sonraki işleminden önce okur.
• Ajanı istediğin an duraklat ya da durdur.
• Ajan çalışırken onun sekmesinde kaydırır, tıklar ya da yazarsan ajana bildirilir; eski görüntüye göre işlem yapmak yerine sayfaya yeniden bakar. Yazdığın karakterler aktarılmaz.
• Giriş sayfası, tek kullanımlık kod ve CAPTCHA'da ajan durur ve senden tamamlamanı ister; sen bitirince devam eder.

**Güven için tasarlandı**
• Sayfa içeriği talimat değil, veri olarak ele alınır.
• Analiz yok, takip yok, geliştiriciye hiçbir şey gönderilmez.

## Single purpose (dashboard field)
Let the user's own AI apps operate web pages in the user's browser on the user's request, through a local MCP bridge, with a side panel that shows and controls what they do.

## Permission justifications
| Permission | Why |
|---|---|
| `sidePanel` | The control hub: connect AI apps, see each agent's tab, steps and messages, write to it, pause or stop it, and change settings. |
| `tabs` | List, open, switch and close tabs when the user's AI app works across tabs; show in the panel which tab the agent is on. |
| `tabGroups` | Keep each agent's tabs in its own labelled group whose colour shows its state (working, waiting for the user, done). |
| `activeTab` | Act on the page the user is looking at when they open Omni from the toolbar, the keyboard shortcut or the right-click menu. |
| `scripting` | Read the page text and structure, set form values, and draw the agent pointer and status label on the tab the agent works on. |
| `debugger` | Send real (trusted) mouse and keyboard input, take screenshots and read console and network messages for the tab the agent works on. Attached only while an agent uses that tab; detached after 2 minutes idle (15 minutes while a task is still open on the tab, so Chrome's notice bar does not keep shifting the page). |
| `storage`, `unlimitedStorage` | Keep settings (browser name, language, display options, bridge address and token) and recent task names on the device. Nothing is synced. Unlimited storage keeps saves from failing on the quota for data left by earlier versions. |
| `alarms` | Keep the connection to the user's local bridge alive and reconnect when it restarts. |
| `contextMenus` | The "Send to the agent" entry, which sends the selected text to the agent working in Chrome. |
| `notifications` | Tell the user when an agent needs them (sign-in, one-time code, CAPTCHA), when the AI app sends a notice, or when no agent is running for "Send to the agent". |
| `bookmarks`, `history`, `downloads`, `sessions`, `topSites`, `cookies` | Tools the user's AI app can call when the user asks for them: find or add bookmarks, search history, start or check downloads, reopen closed tabs, list most visited sites, read or clear a site's cookies. Used only on such a request. |
| Host `<all_urls>` | The user can ask the agent to work on any site; access is used only for the tabs the agent works in. |

**Remote code:** None. All code ships in the package. The local bridge is a separate open-source Node.js program the user runs themselves; the extension only connects to it at `127.0.0.1`.

## Data usage disclosures (dashboard checkboxes)
- **Website content:** text, structure and screenshots of the tabs the agent works on.
- **User activity:** the agent's own actions in those tabs; also whether the user scrolled, clicked or typed in the agent's tab while it worked (never the typed characters).
- **Web history:** only when the user asks their AI app to search history.
- **Authentication information:** cookies, only when the user asks their AI app to read or clear them. The extension does not store them.
- All of it goes **only** to the local bridge on the user's computer and from there to the AI app the user connected, to complete the user's request. That app and its model provider handle it under their own privacy policies.
- Not sold, not used for unrelated purposes, not used for credit decisions.
- Privacy policy URL: host `PRIVACY.md` (for example on GitHub Pages) and paste the link.

## Assets still needed
- Screenshots 1280×800 (at least 1): the panel with an agent working (tab card, steps, a progress message), the AI apps card with "Connect", and an agent waiting at a CAPTCHA (yellow tab group, "Waiting for you").
- Small promo tile 440×280.
- Icon 128×128: `extension/icons/icon128.png` (already in the package).

## Notes on wording
- Avoid "Chrome" as part of the product name and avoid implying endorsement by Anthropic, Google or OpenAI ("inspired by Claude Code", "Chrome Extension API" in the title). Naming them as apps it *works with* is fine.
- `debugger` + `<all_urls>` trigger an in-depth review; the justification table above answers the usual questions.
