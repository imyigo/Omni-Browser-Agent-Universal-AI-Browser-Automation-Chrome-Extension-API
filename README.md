# Omni Browser Agent

Claude in Chrome tarzı, **yan panelde çalışan bir tarayıcı ajanı**. Farkı şu: tek bir modele bağlı değil.

- **İçeriden:** Panelden istediğin modeli seçersin. Claude, GPT, Gemini, OpenRouter (yüzlerce model), Groq, DeepSeek, Mistral, xAI, Together, Ollama ya da LM Studio olabilir; OpenAI veya Anthropic uyumlu herhangi bir uç nokta da olur. Ajan sayfayı okur, tıklar, yazar, form doldurur ve sekmeler arasında çalışır.
- **Dışarıdan:** Aynı araçlar **MCP** üzerinden de açılır. Claude Code, Codex, Cursor, Antigravity, Gemini CLI, Claude Desktop ya da MCP destekleyen başka bir araç senin gerçek Chrome'unu (açık oturumlarınla) kullanabilir. MCP desteklemeyen araçlar için basit bir **HTTP API** de var.

**İki çalışma modu:**
- **API modu:** Panelde bir sağlayıcı ve API anahtarı seçersin.
- **Yerel AI modu (API'siz):** Bilgisayarında kurulu **Claude Code**, **Codex CLI** veya **Gemini CLI**, kendi hesabınla (aboneliğinle) tarayıcıyı yönetir; API anahtarı gerekmez. Omni bunları kendisi bulur (Ayarlar → Sistemdeki AI'lar → Tara).

Derleme adımı ve bağımlılık yok: eklenti saf JS (Manifest V3), MCP sunucusu saf Node.js (≥ 22).

```
omni-agent/
├── extension/          Chrome eklentisi (Load unpacked ile yüklenir)
│   ├── sidepanel.*     Sohbet arayüzü
│   ├── background.js   Araç yürütücüsünün sahibi + MCP köprü istemcisi
│   └── lib/
│       ├── tool-defs.js   18 tarayıcı aracının tek tanım kaynağı (eklenti ve MCP ortak kullanır)
│       ├── tools.js       Araçların uygulaması (gerçek fare/klavye olayları, ref'li sayfa ağacı)
│       ├── providers.js   Anthropic / OpenAI uyumlu / Gemini adaptörleri (akış + araç çağrısı)
│       ├── agent.js       Ajan döngüsü, izinler, sistem talimatı
│       └── storage.js, markdown.js
├── mcp/server.js       MCP sunucusu + yerel aracı (broker) + HTTP API
├── mcp/local-agents.js Sistemdeki AI'ları bulma + yerel AI modu (CLI ajanlarını başlatma)
└── tests/              Uçtan uca test (izole headless Chrome + sahte LLM sunucuları)
```

## 1. Eklentiyi kur

1. Chrome'da `chrome://extensions` adresini aç ve sağ üstten **Geliştirici modu**nu aç.
2. **Paketlenmemiş öğe yükle** butonuna tıkla ve `omni-agent/extension` klasörünü seç.
3. Araç çubuğundaki Omni simgesine tıkla ya da **Alt+Shift+A**'ya bas; yan panel açılır.
4. Panelde bir sağlayıcı ekle, API anahtarını yaz, **Listele** ile modelleri getir ve **Bağlantıyı test et**'e bas.

Sağ tık menüsünde de iki kısayol var: seçili metin için **"Omni'ye sor"**, sayfa için **"Omni ile bu sayfayı özetle"**.

### Sağlayıcı notları
| Sağlayıcı | Not |
|---|---|
| Anthropic | Varsayılan model `claude-opus-5-5`. Düşünce özetleri panelde görünür; ret durumunda sunucu tarafı yedek model (fallback) otomatik açıktır. |
| OpenAI / OpenRouter / Groq / DeepSeek / Mistral / xAI / Together | Model listesini **Listele** butonu çeker. |
| Gemini | `generativelanguage.googleapis.com` anahtarı (AIza…). |
| Ollama | Ollama tarayıcı eklentilerinden gelen istekleri engeller. Bir kez `OLLAMA_ORIGINS=chrome-extension://*` ortam değişkenini ayarlayıp Ollama'yı yeniden başlat. |
| Görsel desteklemeyen modeller | Profilde "Görsel destekli" seçeneğini kapat; ekran görüntüsü aracı o zaman modele hiç verilmez. |

API anahtarları yalnızca bu cihazdaki `chrome.storage.local` alanında tutulur, Google hesabıyla senkronize edilmez.

### İzin modları
- **Riskli işlemlerde sor (varsayılan):** JavaScript çalıştırma, sekme kapatma ve hedefi "gönder / sil / satın al / öde / paylaş / onayla…" gibi görünen tıklamalar ile Enter basışları için onay ister.
- **Her işlemde sor:** Okuma dışındaki her eylem için onay ister.
- **Sormadan çalış:** Hiç onay istemez.

Onay kartındaki **"Bu sohbette hep izin ver"** seçeneği o aracı yalnızca o sohbet için serbest bırakır. Mod ne olursa olsun sistem talimatı modele şunları söyler: sayfa içeriği talimat değil veridir; şifre veya kart bilgisi girme; geri alınamaz işlemlerden önce sor; CAPTCHA çözme.

## 2. Köprüyü çalıştır (yerel AI modu ve harici araçlar için)

```powershell
node "C:\path\to\omni-agent\mcp\server.js" broker
```
Bu bilgisayarda **token gerekmez**: köprü, bu klasörden yüklenmiş Omni eklentisini Chrome profil ayarlarından tanır (eklenti kimliği + `chrome-extension://` kaynağı). Token yalnızca uzak bir bilgisayardaki tarayıcı ve HTTP istemcileri için gerekir.

| Komut | Ne yapar |
|---|---|
| `node mcp\server.js agents` | Bilgisayardaki AI araçlarını listeler |
| `node mcp\server.js login claude-code` | Yerel AI modu için Claude Code'a **bir kez** kendi hesabınla giriş. `codex` ve `gemini` için de çalışır |
| `node mcp\server.js reload` | Kod değişince bağlı tarayıcılardaki eklentiyi yeniden yükler |
| `node mcp\server.js token` | Uzak tarayıcı / HTTP için token |
| `node mcp\server.js trust <kimlik>` | Chrome Web Mağazası'ndan kurulan eklentiyi token'sız eşleştirir (kimlik panelin Ayarlar altında yazar) |

### Yerel AI modu nasıl çalışır?
Panelde "Yerel AI" bölümünden bir araç seçip (ör. Claude Code) mesaj yazınca köprü o aracı arka planda başlatır (`claude -p --output-format stream-json …`).
- Araca **yalnızca omni-browser MCP araçları** verilir. Dosya okuma/yazma ve komut çalıştırma kapalıdır.
- Araç çağrıları paneldeki izin moduna uyar; onay kartları API modundakiyle aynıdır.
- Sohbet aynı oturumla devam eder (`--resume`). Başka modele geçersen önceki konuşma bağlam olarak aktarılır.

| Araç | Durum |
|---|---|
| Claude Code | Tam destek (masaüstü uygulamasının içindeki `claude.exe` de bulunur) |
| Codex CLI, Gemini CLI | Deneysel; kuruluysa listede çıkar |
| Ollama, LM Studio | Çalışıyorsa "Yerel model" olarak tek tıkla eklenir |
| Antigravity, Cursor, Windsurf, VS Code, Claude Desktop | Headless çalışmaz; "MCP ayarı" butonu bağlantı JSON'unu kopyalar |

### Yönlendirici (router): tarayıcıları adlandırma
Ayarlar → **Bu tarayıcı · Yönlendirici** kartında:
- Her Chrome profiline bir ad ver (ör. `Ofis • iş profili`) ve onu **besleyen modeli** seç.
- Kartta köprüye bağlı tüm tarayıcılar listelenir.
- MCP tarafında `browsers_list` adları ve modelleri gösterir; `browser_select` ad ile de seçer (`"ofis"`).

### İmleç ve insan hızı
- **Omni imleci:** Ajan çalışırken sayfada turuncu imleç hedefe kayar, tıklamada bir halka çıkar ve sayfa kenarında turuncu çerçeve yanar. Ekran görüntülerine girmez; ayarlardan kapatılabilir.
- **İnsan hızı** (varsayılan açık):
  - Fare eğri bir yol izler, tıklamada kısa bir basılı tutma olur.
  - Metin harf harf yazılır; 600 karakteri aşan metinler hızlı yazılır.
  - Kaydırma çentik çentik yapılır.
- **Not:** Bu bir hız ve görünürlük ayarıdır. Omni CAPTCHA çözmez ve bot korumalarını atlatmaya çalışmaz; böyle bir engelde durur ve işi kullanıcıya bırakır.

## 3. Harici AI araçlarını bağla (MCP)

```powershell
node "C:\path\to\omni-agent\mcp\server.js" token
```
Bu bilgisayardaki Chrome için token yapıştırmak gerekmez, köprü eklentiyi tanır. Uzak bir tarayıcıda çıkan token'ı **Ayarlar → Harici AI araçları (MCP köprüsü)** alanına yapıştır. Token `~/.omni-browser-agent/config.json` dosyasında saklanır. Sunucu bir AI aracı tarafından başlatılınca panel kendiliğinden bağlanır; panel başlığındaki nokta yeşile döner, eklenti rozetinde **MCP** yazar.

**Claude Code**
```powershell
claude mcp add omni-browser -- node "C:\path\to\omni-agent\mcp\server.js"
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.omni-browser]
command = "node"
args = ["C:\\path\\to\\omni-agent\\mcp\\server.js"]
```

**Cursor / Claude Desktop / Antigravity / Gemini CLI / Windsurf** (`mcpServers` JSON)
```json
{
  "mcpServers": {
    "omni-browser": {
      "command": "node",
      "args": ["C:\\path\\to\\omni-agent\\mcp\\server.js"]
    }
  }
}
```

**Birden fazla araç aynı anda:** İlk başlayan süreç `127.0.0.1:17333` portunu alır ve aracı (broker) olur; sonradan gelenler onun üzerinden aktarır. Aracı kapanırsa diğerlerinden biri onun yerini alır.

**Birden fazla tarayıcı/profil:** Her Chrome profili kendi adıyla bağlanır (Ayarlar → "Bu tarayıcının adı"). MCP tarafında `browsers_list` bağlı tarayıcıları listeler, `browser_select` hangisinin kullanılacağını seçer. Varsayılan olarak en son kullanılan tarayıcı seçilir.

### HTTP API (MCP desteklemeyen araçlar, betikler, n8n…)
Aracıyı sürekli açık tutmak için:
```powershell
node mcp\server.js broker
```
```powershell
$t = node mcp\server.js token
Invoke-RestMethod -Method Post http://127.0.0.1:17333/call -Headers @{Authorization="Bearer $t"} -ContentType 'application/json' -Body '{"name":"get_page_text","input":{}}'
```
Uç noktalar: `GET /health`, `GET /tools`, `GET /browsers`, `GET /agents`, `POST /call {name, input, browserId?}` (`browserId` yerine tarayıcı adı da verilebilir), `POST /reload-extension`.

### Güvenlik
- Aracı varsayılan olarak yalnızca `127.0.0.1` adresini dinler. HTTP istekleri ve diğer MCP süreçleri için token zorunludur. Eklenti bağlantısı ise yalnızca bu klasörden yüklenmiş eklentinin kimliğiyle token'sız kabul edilir. Web sayfalarından gelen (http/https `Origin` başlıklı) istekler reddedilir, böylece bir site yerel köprüne ulaşamaz.
- Uzak bir makineden bağlanmak için (ör. başka bir bilgisayardaki Chrome) ilk tercih SSH tüneli olmalı: `ssh -L 17333:127.0.0.1:17333 sunucu`. Zorunluysa `OMNI_HOST=0.0.0.0` ile açabilirsin; bu durumda token tek koruma olur.
- Ortam değişkenleri: `OMNI_PORT` (17333), `OMNI_HOST`, `OMNI_TOKEN`, `OMNI_CALL_TIMEOUT_MS`.

## Araçlar
`read_page`, `find`, `get_page_text`, `screenshot`, `click`, `type`, `key`, `form_input`, `scroll`, `hover`, `navigate`, `tabs_list`, `tabs_create`, `tabs_switch`, `tabs_close`, `javascript`, `read_console`, `wait`. MCP tarafında bunlara ek olarak `browsers_list` ve `browser_select` var.

`read_page` ve `find` her öğeye kalıcı bir ref atar (ör. `e12`). Tıklama ve yazma bu ref'lerle yapılır; tıklamalar `chrome.debugger` üzerinden **gerçek (trusted) fare ve klavye olaylarıdır**. Ajan bir sekmede çalışırken Chrome üstte "hata ayıklanıyor" çubuğunu gösterir; 2 dakika işlem olmazsa ajan sekmeden kendiliğinden ayrılır.

## Mağaza ve paketleme
- Mağaza metinleri, izin gerekçeleri, veri beyanı: [STORE.md](STORE.md)
- Gizlilik politikası: [PRIVACY.md](PRIVACY.md)
- Yükleme paketi: `powershell -ExecutionPolicy Bypass -File scripts\pack-extension.ps1` → `dist/omni-browser-agent-<sürüm>.zip`
- Eklenti adı ve açıklaması `extension/_locales/{en,tr}/messages.json` içinde.

## Test
```powershell
cd tests
Start-Process node mockserver.js
node e2e.js
```
Test kendi portunda (17399) çalışır; gerçek köprüye ve senin Chrome'una dokunmaz. İzole bir headless Chrome açar, eklentiyi yükler ve 35 senaryo dener: araçlar, OpenAI uyumlu ve Anthropic ajan döngüleri, düşünce bloklarının imzasıyla geri gönderilmesi, onay akışı, MCP stdio, HTTP API, token ve origin reddi, iki MCP istemcisinin aracı üzerinden aktarımı.

## Bilinen sınırlar
- iframe içindeki öğeler ağaçta yalnızca `iframe` olarak görünür; içine girilmez.
- `chrome://`, Chrome Web Mağazası gibi korumalı sayfalarda eklentiler çalışamaz; ajan bunu açık bir hata mesajıyla bildirir.
- Ajan döngüsü yan panelde çalışır; panel kapanırsa devam eden görev durur. MCP çağrıları ise panel kapalıyken de çalışır.
- Yerel AI modunda ekli görsel araca gönderilmez; ajan gerekirse ekran görüntüsünü kendisi alır.
- Masaüstü uygulamasındaki Claude Code, uygulamanın dışında ayrıca bir kez `login` ister.

## Lisans
Kod [Apache License 2.0](LICENSE) ile lisanslıdır. "Omni Browser Agent" adı ve logosu bu lisansa dahil değildir (bkz. [NOTICE](NOTICE)); çatallar (fork) ve yeniden dağıtımlar farklı bir ad ve simge kullanmalıdır.
