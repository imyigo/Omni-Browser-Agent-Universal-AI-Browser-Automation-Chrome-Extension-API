# Omni Browser Agent

**Herhangi bir AI ajanı, gerçek Chrome'unu ve masaüstünü MCP üzerinden kullanabilsin.** Antigravity, Claude Code, Codex, Cursor, Gemini CLI, Claude Desktop ya da MCP destekleyen herhangi bir araç, giriş yaptığın Chrome'da sayfayı okur, tıklar, yazar, form doldurur ve sekmeler arasında çalışır. Sen de Chrome'un yan panelinden onu izler ve kontrol edersin.

- **Tek tıkla bağlantı, API anahtarı yok:** yan panel bilgisayarındaki AI uygulamalarını bulur ve Omni'yi tek tıkla onların MCP ayarına ekler.
- **Ne yaptığını görürsün:** ajanın kendi fare imleci sayfada hareket eder, sekmeleri onun adını taşıyan bir sekme grubunda durur, yan panel de çalıştığı sekmeyi, canlı mesajlarını ve planını gösterir.
- **O çalışırken aynı sekmeyi kullanabilirsin:** kaydır, tıkla, yaz; Omni neyi değiştirdiğini ajana söyler, ajan eski görüntüye göre davranmak yerine yeniden kontrol eder.
- **Masaüstü de var:** masaüstü ekran görüntüsü, fare, klavye ve pencere araçları (Windows ve macOS). Geri kalan her şey için basit bir **HTTP API** var.

Derleme adımı ve bağımlılık yok: eklenti saf JavaScript (Manifest V3), köprü saf Node.js (≥ 22). Arayüz İngilizce ve Türkçe; dil Ayarlar → Bu tarayıcı → Dil bölümünden seçilir, "Otomatik" Chrome'un dilini izler.

🇬🇧 [English README](README.md)

## 1. Eklentiyi kur
```bash
git clone https://github.com/imyigo/Omni-Browser-Agent-Universal-AI-Browser-Automation-Chrome-Extension-API.git omni-agent
```
- **Kaynaktan:** `chrome://extensions` adresini aç, **Geliştirici modu**nu aç, **Paketlenmemiş öğe yükle** ile `omni-agent/extension` klasörünü seç.
- **Chrome Web Mağazası:** yakında.

Paneli araç çubuğu simgesiyle ya da **Alt+Shift+A** ile aç.

### Yan panel
- **Yerel AI uygulamaları (MCP):** **Tara** bilgisayardaki AI uygulamalarını listeler; **Bağla** o uygulamanın MCP ayarına `omni-browser` ekler (tekrar tıklayınca kaldırır). Tarama için köprü gerekir (aşağıda); panel kurulum dosyasını da sunar.
- **Canlı etkinlik:** ajan çalışırken panel kimin çalıştığını, adımlarını, mesajlarını (`update_user`) ve planını gösterir; **Duraklat**, **Durdur** düğmeleri ve bir mesaj kutusu vardır. **Çalışılan sekme** kartı ajanın işlem yaptığı sekmeyi (başlık, site, şu an baktığın sekme olup olmadığı) **Sekmeye git** düğmesiyle, diğer sekmelerini de küçük etiketler olarak gösterir.
- **Sağ tık → Ajana gönder:** sayfada bir metin seçip Chrome'da çalışan ajana gönder; mesaj kutusuna yazmışsın gibi ulaşır.
- **Bağlı tarayıcılar** ve **Ayarlar** (tarayıcı adı, dil, imleç, her işlemden sonra ekran görüntüsü, insan hızı, arka planda çalışma, sekme grupları).

## 2. Köprüyü çalıştır
Köprü, MCP ile bağlı bir AI uygulaması açılınca kendiliğinden başlar. Tek başına çalıştırmak için:
```bash
node omni-agent/mcp/server.js
```
Klon olmadan: `npx -y github:imyigo/Omni-Browser-Agent-Universal-AI-Browser-Automation-Chrome-Extension-API` (paket npm'de yayınlı değil, bu yüzden `npx omni-browser-agent` çalışmaz). Paneldeki **Kurulum dosyasını indir** düğmesi köprüyü bilgisayarla birlikte açılan bir arka plan hizmeti olarak kurar.

Panel kendiliğinden bağlanır; başlıktaki nokta yeşile döner, rozette **MCP** yazar. Komutlar (`omni-agent` klasöründe çalıştır):

| Komut | Ne yapar |
|---|---|
| `node mcp/server.js agents` | Bilgisayardaki AI uygulamalarını listeler |
| `node mcp/server.js trust <eklenti-kimliği>` | Mağazadan kurulan eklentiyi token'sız eşleştirir (kimlik Ayarlar'ın en altında yazar) |
| `node mcp/server.js token` | Uzak tarayıcı ve HTTP API için token |
| `node mcp/server.js reload` | Bağlı tarayıcılardaki eklentiyi yeniden yükler |
| `node mcp/server.js install [eklenti-kimliği]` / `uninstall` | Arka plan hizmetini kurar ya da kaldırır (bu klasördeki köprüyü çalıştırır) |

Bu repodan paketlenmemiş olarak yüklenen eklentiyi köprü kimliğinden ve `chrome-extension://` kaynağından kendisi tanır; aynı bilgisayarda token gerekmez.

### Yönlendirici: tarayıcıları adlandır
Ayarlar → **Bu tarayıcı · Yönlendirici** kartında:
- Her Chrome profiline bir ad ver (ör. `Ofis • iş profili`).
- Köprüye bağlı tüm tarayıcılar burada listelenir.
- MCP tarafında `browsers_list` adları gösterir; `browser_select` adla da seçer (`"ofis"`).

### Arka planda, kendi sekme grubunda çalışır
- Her ajan **kendi çalışma sekmesinde** çalışır: ilk çağrısında açık olan sekme ya da belirttiği sekme. Açtığı sekmeler de arka planda aynı gruba girer.
- Sen başka sekmelere geçip işine devam edebilirsin. Tıklama, yazma ve ekran görüntüsü ajanın sekmesine hata ayıklayıcı üzerinden gider; senin sekmen öne alınmaz, ekranın ele geçirilmez.
- **Her ajana tek ve sabit bir grup,** onun adıyla ve renginde: `Antigravity · çalışıyor`, `Antigravity · seni bekliyor` (sarı: bir giriş ya da CAPTCHA seni bekliyor), `Antigravity · duraklatıldı`. Her ajanın kendi grubu ve rengi vardır; iki ajan aynı grubu paylaşmaz.
- **Görevler arasında yerinde durur:** 2 dakika çağrı gelmezse grup sadece ajanın adını gösterir, çerçeve ve imleç kaybolur. Sonraki çağrı yeni sekme ve grup açmak yerine aynı sekmede, aynı grupta devam eder. 30 dakika çağrı gelmezse iş biter.
- **Yeniden başlatma sekmeleri korur:** MCP sunucu süreci yeniden başlarsa (ör. ajanı yeniden yüklersen) yeni süreç aynı sekmeyi, grubu ve diğer sekmeleri devralır.
- **Senin tercihin geçerli:** grubun adını değiştirirsen Omni senin adını korur; bir sekmeyi gruptan çıkarırsan Omni onu yeniden gruba almaz.
- İkisi de Ayarlar'dan kapatılabilir (*Ben başka sekmeleri kullanırken…*, *Her görevin sekmelerini … sekme grubuna al*).

### Aynı anda birden fazla sekme
- `tabs_create` ajanın grubunda bir sekme açar (varsayılan olarak arka planda) ve onu çalışma sekmesi yapar; önceki sekmeler de ajanın olarak kalır.
- Her araç `tabId` alır: ajan sekme değiştirmeden kendi sekmelerinden birinde işlem yapar; `tabs_switch` çalışma sekmesini değiştirir. Ref'ler, ekran görüntüleri ve ekran izleme her sekme için ayrı tutulur.
- `tabs_list` çalışma sekmesini (`>`), ajanın diğer sekmelerini (`+`) ve senin baktığın sekmeyi (`*`) işaretler.
- Birden fazla ajan aynı anda, her biri kendi grubunda çalışabilir; panel her ajan için bir etiket gösterir.

### Ajanın fare imleci
- Ajanın adını taşıyan **beyaz bir fare imleci** her hedefe eğri bir yolla gider ve basar; her işlemde görünür: tıklama, üzerine gelme, yazma, kaydırma, sürükleme ve okuma adımları. Gerçek bir imleç gibi şekil değiştirir: ok, bağlantı ve düğmelerin üstünde el, yazı alanlarında I imleci, sürüklerken tutan el.
- Sayfaya **aynı yol boyunca gerçek fare olayları** gider; açılır menüler ve ipuçları sana nasıl tepki veriyorsa ona da öyle verir. İmleç tam tıklamanın yapıldığı yerde durur.
- Ajanın son işlem yaptığı yerde kalır, sayfa yenilense de; ajanın ekran görüntülerinde de çizilir, böylece ajan imlecinin nerede olduğunu bilir (ajana bunun sayfanın parçası olmadığı söylenir).
- **İnsan hızı (varsayılan açık):**
  - Fare eğri bir yol izler, tıklamada kısa bir basma olur.
  - Metin harf harf yazılır; 600 karakteri aşan metinler bir seferde yazılır.
  - Kaydırma adım adım yapılır.
- İmleç ve sayfa çerçevesi Ayarlar'dan kapatılabilir.

### Giriş ve CAPTCHA: iş sana bırakılır
- Omni CAPTCHA ("Ben robot değilim") **çözmez**, şifre veya tek kullanımlık kod girmez, bot korumasını atlatmaya çalışmaz. Ajan böyle bir engele gelince durur ve işi sana bırakır: grup sarıya döner (`Antigravity · seni bekliyor`), sekmede *Seni bekliyor · CAPTCHA* yazar, yan panel ne yapman gerektiğini söyler.
- Sen sekmede çözersin. Ajan `wait_for_handoff` kullanıyorsa doğrulama kalkar kalkmaz kendiliğinden devam eder; panelde ya da sayfada **Tamam / Devam Et**'e de basabilirsin.

## 3. Harici AI araçlarını bağla (MCP)
En kolayı: yan panel → **Yerel AI uygulamaları** → uygulamanın yanındaki **Bağla**. Elle yapmak için uygulamayı `omni-agent` klasöründeki `mcp/server.js` dosyasına yönlendir (tam yolunu yaz):

**Claude Code**
```bash
claude mcp add omni-browser -- node /yol/omni-agent/mcp/server.js
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.omni-browser]
command = "node"
args = ["/yol/omni-agent/mcp/server.js"]
```

**Cursor / Claude Desktop / Antigravity / Gemini CLI / Windsurf** (`mcpServers` JSON; Antigravity: `~/.gemini/antigravity/mcp_config.json`)
```json
{
  "mcpServers": {
    "omni-browser": { "command": "node", "args": ["/yol/omni-agent/mcp/server.js"] }
  }
}
```

- **Aynı anda birden fazla araç:** İlk başlayan süreç `127.0.0.1:17333` portunu alır ve aracı (broker) olur, diğerleri onun üzerinden aktarır. O kapanırsa yerini başka biri alır.
- **Birden fazla tarayıcı veya profil:** Her biri kendi adıyla bağlanır; seçim `browsers_list` ve `browser_select` ile yapılır. Varsayılan olarak en son kullanılan tarayıcı seçilir.

### HTTP API
Uç noktalar: `GET /health`, `GET /tools`, `GET /browsers`, `GET /agents`, `POST /call {name, input, browserId?}` (`browserId` yerine tarayıcı adı da verilebilir), `POST /reload-extension`. Kullanım örneği İngilizce README'de.

### Güvenlik
- Köprü yalnızca `127.0.0.1` adresini dinler.
- HTTP istekleri ve diğer MCP süreçleri token ister. Eklenti bağlantısı yalnızca güvenilir eklenti kimlikleri için token'sız kabul edilir.
- Web kaynaklı (`http/https` `Origin` taşıyan) istekler reddedilir; böylece web siteleri köprüne ulaşamaz.
- Başka bir bilgisayardaki tarayıcı için SSH tüneli öner: `ssh -L 17333:127.0.0.1:17333 sunucu`. Zorunluysa `OMNI_HOST=0.0.0.0` ile açabilirsin; bu durumda tek koruma token olur.

## Güncelleme
```bash
cd omni-agent
git pull
```
Sonra:
1. **Eklentiyi yeniden yükle:** `chrome://extensions` → Omni Browser Agent'taki yenile düğmesi (ya da köprü çalışırken `node mcp/server.js reload`). Klasörü yerinde güncelle: Chrome paketlenmemiş bir eklentinin kimliğini klasöründen üretir, başka klasörden yüklenen kopya yeni ayarlarla sıfırdan başlar.
2. **Köprüyü yeniden başlat:** AI uygulamandaki `omni-browser` MCP sunucusunu yeniden başlat (ya da uygulamayı yeniden aç). Arka plan hizmetini kurduysan `node mcp/server.js install` komutunu yeniden çalıştır; Windows'ta önce eski `node … server.js` sürecini (Görev Yöneticisi) kapat, çünkü eski köprü kapanana kadar portu tutar.
3. **Kontrol et:** `curl -s http://127.0.0.1:17333/health` köprünün `version` bilgisini, `browsers_list` aracı ve paneldeki tarayıcı listesi de eklentinin sürümünü gösterir. İkisi de `extension/manifest.json` ile aynı olmalı.

AI uygulamanın MCP ayarı `npx …` ya da `~/.omni-browser-agent/runtime` içindeki bir kopyayı çalıştırıyorsa bunu `node /yol/omni-agent/mcp/server.js` olarak değiştir; yoksa uygulama eski köprüyü başlatmaya devam eder.

## Araçlar
Sayfa: `read_page`, `find`, `get_page_text`, `screenshot`, `click`, `type`, `key`, `form_input`, `scroll`, `hover`, `drag`, `upload_file`, `dismiss_popups`, `dialog`, `navigate`, `wait`, `javascript`, `read_console`, `read_network`.
Sekmeler ve Chrome: `tabs_list`, `tabs_create`, `tabs_switch`, `tabs_close`, `tab_manage`, `tab_groups`, `windows`, `bookmarks`, `history`, `downloads`, `sessions`, `cookies`.
Seninle iletişim: `update_user`, `notify`, `agent_status`, `wait_for_handoff`. MCP tarafında ayrıca `browsers_list`, `browser_select` ve 5 masaüstü aracı (`desktop_screenshot`, `desktop_mouse`, `desktop_type`, `desktop_key`, `desktop_windows`).

`read_page` ve `find` her öğeye kalıcı bir ref atar (ör. `e12`). Tıklama ve yazma bu ref'lerle yapılır ve `chrome.debugger` üzerinden **gerçek (trusted) fare ve klavye olayları** üretir. Ajan bir sekmede çalışırken Chrome üstte "hata ayıklanıyor" çubuğunu gösterir. Ajan sekmeye bağlı olduğu sürece çubuk açık kalır (sayfa aşağı yukarı zıplamaz); son işlemden 15 dakika sonra ya da iş bittikten 2 dakika sonra kaybolur.

### Ekran izleme ve canlı bilgi
- **Ekran izleme:** ajanın sekmesinde siz de kaydırabilir, tıklayabilir, yazabilirsiniz. Omni her adımdan önce ajanın önceki adımından bu yana neyin değiştiğine bakar ve ajana bildirir (`[SCREEN WATCH]`: ne yaptığınız, yeni kaydırma konumu, URL değişikliği ve ajanın önceki adımı). Böylece ajan eski görüntüye göre davranmak yerine yeniden kontrol eder. Yazılan karakterler asla kaydedilmez, sadece yazıldığı bilgisi tutulur.
- **Eski ekran görüntüsüne tıklama yok:** ekran görüntüsü artık kaydırma konumuyla uyuşmayan koordinatlı tıklama/hover/sürükleme reddedilir (`[STALE COORDINATES]`) ve yeni bir ekran görüntüsü döner; ajan yanlış öğeye basmak yerine hedefi yeniden seçer.
- **Her sonucu görür:** her tıklama, yazma, tuş, kaydırma ve sayfa açmadan sonra sonuca otomatik bir ekran görüntüsü eklenir (Ayarlar → *Her tıklama, yazma ve kaydırmadan sonra ajana ekran görüntüsü gönder*). Ekran hiç değişmediyse aynı görüntü tekrar gönderilmez.
- **Neyin değiştiğini söyler:** `[PAGE CHANGE]` bir işlemin ne yaptığını yazar: yeni çıkan metin (ör. *"Sepete eklendi: 3 ürün"*), açılan/kapanan pencere, yeni sekme, indirme, değişen form değeri, yeni URL/başlık ve ekranın değişen bölgesi. Yavaş sayfalara 1,5 sn'ye kadar süre tanınır. `[NO VISIBLE CHANGE]` işlemin hiçbir şey yapmadığı anlamına gelir (sayfada ve ekran görüntüsünde kontrol edilir); ajan işe yaramış gibi devam etmez. Canvas, video ve iframe içeriği görüntüyle karşılaştırılır; canvas'a çizim boşa tıklama sanılmaz.
- **Numaralı ekran görüntüleri:** tıklanabilir öğeler pembe çerçeveyle ve ref etiketiyle (`e12`) işaretlenir, görüntünün altında etiket listesi gelir. Ajan piksel tahmin etmek yerine etikete tıklar; etiketler kaydırmadan sonra da çalışır.
- **Hedefte kalan tıklama:** imleç hedefe giderken sayfa kayarsa (ör. sen kaydırırsan) tıklama öğeye yeniden nişan alır. Sayfa yeniden çizildiyse ve eski ref kaybolduysa ajana aynı öğenin yeni ref'i söylenir. Sen bu arada klavye odağını başka yere taşıdıysan ref'siz yazma bekletilir; metin yanlış alana gitmez.
- **Akıllı bekleme:** `wait` sabit süre beklemek yerine bir metnin çıkmasını (`until_text`), kaybolmasını (`until_text_gone`) veya URL'yi (`until_url`) bekleyebilir.
- **Canlı bilgi ve plan:** MCP istemcilerinden (Antigravity, Cursor, Claude Code…) her adımı sohbette kısaca anlatmaları istenir. `update_user(message, plan)` ilerleme mesajlarını yan panelde ve çalışılan sekmede anında gösterir; görevin kontrol listesini (✓ bitti, ▶ şimdi, ○ sırada) tutar. Bu listeyi yan panel gösterir, `agent_status` döndürür; uzun görevlerde ajan yolunu kaybetmez.
- **Önce senin mesajın:** yan panelden veya sekmeden not gönderdiğinde ajanın bir sonraki işlemi, ajan mesajı okuyana kadar bekletilir (`[ACTION NOT PERFORMED — NEW MESSAGE FROM THE USER]`). Okuma araçları çalışmaya devam eder.

## Mağaza ve paketleme
- Mağaza metinleri, izin gerekçeleri ve veri beyanı: [STORE.md](STORE.md)
- Gizlilik politikası: [PRIVACY.md](PRIVACY.md)
- Yükleme paketi: `npm run pack:extension` → `dist/omni-browser-agent-<sürüm>.zip`

## Test
```bash
node tests/mcp-compat.js     # MCP protokolü, broker/aktarma, istemci profilleri
node tests/screen-watch.js   # ekran izleme, eski koordinat koruması, değişiklik tespiti
node tests/workspace.js      # imleç, sabit sekme grupları, çoklu sekme, CAPTCHA devri
node tests/e2e.js            # araçlar uçtan uca, MCP stdio, HTTP API, panel, dil değişimi
```
Testler kendi portunda (17399) çalışır, gerçek köprüne ve Chrome'una dokunmaz. Her biri yalıtılmış headless bir Chrome başlatır, eklentiyi yükler ve deneme sayfalarını kendisi açar. Tarayıcıyı `CHROME=/yol/chrome` ile seçebilirsin; `e2e.js` için gerçek pencereli Chrome: `HEADFUL=1` (Linux'ta `HEADFUL=1 xvfb-run -a node tests/e2e.js`).

## Bilinen sınırlar
- Korumalı sayfalar (`chrome://`, Chrome Web Mağazası) eklentilerce kontrol edilemez; ajan bunu açıkça söyler.
- Ajan bir sekmede çalışırken Chrome üstte "hata ayıklanıyor" çubuğunu gösterir.
- Masaüstü araçları Windows ve macOS'ta çalışır; Linux'ta desteklenmediklerini bildirirler.
- Ajanın her adımı kendi sohbetinde anlatıp anlatmaması ajana bağlıdır; yan panel `update_user` mesajlarını ve adımları her zaman gösterir.

## Lisans
Kod [Apache License 2.0](LICENSE) ile lisanslıdır. "Omni Browser Agent" adı ve logosu lisansa dahil değildir (bkz. [NOTICE](NOTICE)); çatallar ve yeniden dağıtımlar farklı bir ad ve simge kullanmalıdır.
