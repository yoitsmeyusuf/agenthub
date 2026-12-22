# agenthub teams — Ajanlar arası koordinasyon, broker ve smolagents tarzı ekipler

Tarih: 2026-12-22 · Durum: onaylandı (agy genel MCP kaydı dahil) · Önceki tasarım: `2026-12-22-agenthub-design.md`

## 1. Amaç ve neden

Orkestratör (Claude) görev dağıttıktan sonra alt ajanlar birbirinden habersiz çalışıyor;
aynı alanda çalışanlar birbirinin dosyasını bozabiliyor, arayüz değişikliğini
bilmiyor, aynı işi iki kez yapabiliyor. Kullanıcı:
- ajanların birbirinin yaptıklarından **mutlaka haberdar** olmasını,
- bir **mesaj aracısı (broker)** üzerinden ajanların **kendi aralarında konuşmasını**
  (özellikle aynı işleri yapanlar),
- bunun Hugging Face **smolagents**'a benzemesini istiyor.

Kullanıcının seçimleri: konuşma türü **(a) koordinasyon** (bildirim, sahiplenme,
arayüz değişikliği, bitti özeti) — soru-cevap bekleyen tam işbirliği değil; smolagents'tan
**üç özellik**: ortak adım belleği, kodla ekip tanımlama, ajanların birbirini çağırması;
broker **dosya tabanlı (A)**; ekip tanımı **TypeScript dosyası (A)**.

Başarı: Claude bir ekibi başlatır; iki `build` ajanı aynı modülde çalışırken biri
`store.ts`'yi sahiplenir, diğeri bunu görüp ona mesaj atar ya da kendi kısmına
geçer; biri arayüzü değiştirince diğeri bir sonraki adımda bunu okur; kullanıcı
`agenthub watch`'ta mesajları ve ajanlar arası okları canlı görür.

## 2. Hedefler / hedef dışı / anti-hedefler

**Hedefler**
- Ekip kanalı: aynı ekipteki ajanların paylaştığı, kalıcı, sıralı bir olay günlüğü
  (mesajlar, sahiplenmeler, adımlar, bitti özetleri).
- MCP broker: `agenthub mcp` stdio sunucusu; araçlar: `team_read`, `team_post`,
  `team_claim`, `team_release`, `team_done`, `team_step`, `ask_agent`.
- Haberdarlık: her ajanın istemine başlangıçta ekip durumu enjekte edilir; ajan
  çalışırken `team_read` ile yenisini çeker.
- smolagents tarzı: ortak adım belleği (yapılandırılmış adımlar), `agenthub.team.ts`
  ile kodla ekip tanımı, `ask_agent` ile ajanın ajanı çağırması (derinlik sınırlı).
- Görünürlük: `watch`/`log`/`show` ekip mesajlarını ve ajan→ajan oklarını gösterir.

**Hedef dışı**
- Soru sorup cevap **bekleyen** senkron konuşma (seçenek b). `ask_agent` bir alt
  çağrıdır (alt ajan çalışır, sonucu döner), eşler arası bekleme değil.
- Ağ üzerinden/çok makineli broker, kalıcı daemon.
- Python paketi (smolagents'ın dili) — TypeScript seçildi.
- API ajanlarının çalışırken konuşması (araçları yok; yalnızca başlangıç enjeksiyonu görür).

**Anti-hedefler**
- Ajanların birbirini sonsuz çağırması (derinlik ve limit zorunlu).
- Sahiplenmenin dosya kilidine dönüşüp işi kilitlemesi — sahiplenme **tavsiyedir**,
  süre aşımı vardır; zorlamaz.
- Kullanıcının genel agy/opencode ayarlarını sessizce değiştirmek.
- Broker'ın ajan çıktılarındaki gizli değerleri kanala kopyalaması (yalnızca ajanın
  bilerek gönderdiği metin kanala girer).

## 3. Kısıtlar ve doğrulanmış durum (2026-12-22)

- **OpenCode:** MCP sunucusu çalıştırma başına `OPENCODE_CONFIG_CONTENT` ortam
  değişkeniyle enjekte edilebiliyor — `{"mcp":{"<ad>":{"type":"local","command":[...]}}}`.
  Test edildi: `plan` ajanı aracı listeledi ve çağırdı.
- **agy:** oturum bazlı MCP yok (`--settings` `mcpServers`/`mcp_servers` reddediyor).
  Yalnızca genel kayıt: `agy mcp add [flags] <ad> <komut> [args...]` →
  `~/.gemini/config/mcp_config.json`. Bu yüzden agy için **tek seferlik genel kayıt**
  gerekir ve sunucu kimliği ortamdan öğrenemez.
- **Kimlik:** her ajana `agenthub run` istem başına `run_id` yazar; tüm broker
  araçları `run_id` parametresi alır (OpenCode'da ayrıca `AGENTHUB_RUN_ID` env'i
  MCP sunucusuna verilir ve parametre yoksa o kullanılır). Broker `run_id`'den ekip ve
  ajan adını `runs.jsonl` ile çözer; bilinmeyen `run_id` → araç hatası.
- `opencode:plan` ve `agy` read-only modları kabuk çalıştıramaz ama MCP araçlarını
  kullanabilir (OpenCode'da doğrulandı; agy'de genel kayıt sonrası doğrulanacak).
- Mevcut kayıt modeli (`runs.jsonl`, append-only, son satır kazanır) korunur.

## 4. Değerlendirilen yaklaşımlar

**Broker taşıma katmanı**
- **A) Dosya tabanlı — SEÇİLDİ.** Kanal = `~/.local/share/agenthub/teams/<team>.jsonl`.
  Her MCP sunucusu `O_APPEND` ile tek satır yazar (satır < 4 KiB → atomik), okurken
  bayt ofseti tutar, ~1 sn yoklar. Daemon yok, çökme güvenli, `watch` aynı dosyayı okur.
- B) Merkezi soket servisi: anlık ve bekleme dostu, ama yaşam döngüsü/kurtarma
  karmaşık. Koordinasyon (a) için gereksiz.

**Ekip tanımı**
- **A) `agenthub.team.ts` — SEÇİLDİ.** Node 24 tip ayıklamayla doğrudan yüklenir
  (JSX yok); projenin dili, tip kontrollü.
- B) Python (smolagents'a en yakın) — ikinci dil/paket; reddedildi.
- C) YAML — basit ama "kod" hissi yok; reddedildi.

## 5. Tasarım

### 5.1 Kavramlar

- **Ekip (team):** adı olan bir çalışma grubu; bir kanal dosyası; isteğe bağlı bir
  `agenthub.team.ts` tanımı.
- **Üye:** ekip içinde çalışan bir `agenthub run` çağrısı (`runId`, `agent`, rol/görev).
- **Kanal olayı** (`teams/<team>.jsonl` satırı):
  `{ id, ts, team, runId, agent, kind, ... }`, `kind` ∈
  - `joined` (görev özeti, dosya ipuçları), `left` (çıkış durumu)
  - `message` `{ to?: agent|runId|'all', text }`
  - `claim` `{ paths[], note?, ttlMs }`, `release` `{ paths[] }`
  - `step` `{ n, action, observation?, filesChanged?[], tokens? }` — smolagents'ın
    `ActionStep`'ine karşılık gelen yapılandırılmış adım
  - `interface_change` `{ symbol, before?, after, file }`
  - `done` `{ summary, filesChanged[], followUps?[] }`
  - `ask` / `answer` — `ask_agent` çağrısının başlangıcı ve sonucu (`childRunId`)
- Olay metinleri 4000 karakterle sınırlanır (fazlası kesilir, `truncated: true`).

### 5.2 MCP broker (`agenthub mcp`)

- Stdio MCP sunucusu (JSON-RPC 2.0; `initialize`, `tools/list`, `tools/call`).
- Araçlar (hepsi `run_id` alır; OpenCode'da env'den varsayılan):

| Araç | Girdi | Döner |
|------|-------|-------|
| `team_read` | `run_id`, `since?` (olay id'si) | Son okumadan beri yeni olaylar (kendi olayları hariç) + güncel sahiplenmeler + üyelerin son adım özetleri; ilk çağrıda tüm durum |
| `team_post` | `run_id`, `text`, `to?` | olay id'si |
| `team_claim` | `run_id`, `paths[]`, `note?`, `ttl_minutes?` (vars. 30) | Çakışan aktif sahiplenmeler varsa listesi (yine de kaydeder, tavsiye niteliğinde) |
| `team_release` | `run_id`, `paths[]` | ok |
| `team_step` | `run_id`, `action`, `observation?`, `files_changed?[]` | ok |
| `team_interface_change` | `run_id`, `symbol`, `after`, `file`, `before?` | ok |
| `team_done` | `run_id`, `summary`, `files_changed[]`, `follow_ups?[]` | ok |
| `ask_agent` | `run_id`, `agent`, `task`, `additional_args?` (obje) | Alt ajanın çıktı metni (smolagents `managed_agent(task, additional_args) -> str`) |

- `ask_agent`: `agenthub run <agent> --team <aynı> --parent-run <run_id> --depth <d+1>`
  alt süreci senkron çalıştırır; `depth > maxDepth` (vars. 2) → araç hatası;
  limitler normal sayılır (limit dolu → araç hatası, metinde `limit reached`).
  Alt ajan da ekibe üye olarak katılır. Ağaçta ebeveyn çağrının çocuğu olarak görünür.
- Sunucu yazmayı yalnızca `teams/` altına yapar; kanalda bulunmayan `run_id` reddedilir.

### 5.3 `agenthub run` değişiklikleri

- Yeni seçenekler: `--team <ad>`, `--role "<kısa rol>"`, `--parent-run <runId>`,
  `--depth <n>` (iç kullanım).
- `--team` verildiğinde:
  1. `joined` olayı yazılır; `RunRecord`'a `team`, `depth`, `parentRun` eklenir.
  2. İstemin başına **ekip başlangıç bloğu** eklenir: run_id, ekip adı, üyeler ve
     görevleri, aktif sahiplenmeler, son 20 mesaj, üyelerin son adım özetleri, ve
     **ekip kuralları**:
     - işe başlarken `team_read` çağır; düzenleyeceğin dosyaları `team_claim` ile sahiplen,
     - başkasının sahiplendiği dosyaya dokunmadan önce `team_post` ile ona yaz ve
       `team_read` ile yanıta bak (bekleme zorunlu değil),
     - herkese açık bir arayüzü değiştirince `team_interface_change`,
     - her anlamlı adımdan sonra `team_step`, bitince `team_done`.
  3. OpenCode: `OPENCODE_CONFIG_CONTENT` ile `agenthub` MCP sunucusu enjekte edilir
     (mevcut değişkenle birleştirilir), `AGENTHUB_RUN_ID` env'i verilir.
  4. agy: genel kayıt yoksa uyarı yazılır (`agenthub setup agy` önerilir) ve ajan
     yalnızca başlangıç bloğuyla çalışır.
  5. API ajanları: yalnızca başlangıç bloğu (araçsız); bitince runner onlar adına
     `done` olayını çıktının ilk 1000 karakteriyle yazar.
- Ajan çıkınca runner `left` olayını yazar ve süresi dolmamış sahiplenmelerini bırakır.
- Ajan hiç `team_done` çağırmadıysa runner çıktının özetiyle `done` yazar
  (`auto: true`) — "mutlaka haberdar" garantisi.

### 5.4 Ekip tanımı — `agenthub.team.ts` ve `agenthub team`

```ts
import { team, agent } from 'agenthub/team';

export default team({
  name: 'adapters',
  description: 'Okuyucu modülleri',
  maxDepth: 2,
  managed: ['opencode:plan', 'agy:pro'],      // ask_agent ile çağrılabilecekler
  members: [
    agent('opencode:build', { role: 'claude adapter', task: '...', files: ['src/adapters/claude.ts'] }),
    agent('agy:edit',       { role: 'agy adapter',    task: '...', files: ['src/adapters/agy.ts'] }),
  ],
});
```

- `agenthub/team` paketi `team()` ve `agent()` yardımcılarını ve tiplerini dışa verir
  (`package.json` `exports` ile).
- `agenthub team run [dosya] [--bg]`: dosyayı yükler (`import()`), üyeleri paralel
  `agenthub run --team` ile başlatır, hepsi bitince ekip özetini (her üyenin `done`
  özeti, çakışmalar, açık takipler) yazar.
- `agenthub team status <ad>`: üyeler, durumları, aktif sahiplenmeler, son mesajlar.
- `agenthub team tail <ad>`: kanalı canlı akıtır (watch'un ekip filtresi).
- `managed` listesindeki ajanlar başlangıç bloğunda adları ve açıklamalarıyla
  listelenir (smolagents'ın yönetici istemindeki managed agents listesi gibi).
- Orkestratör (Claude) ekipleri ya `agenthub team run` ile ya da tek tek
  `agenthub run --team` ile başlatabilir; Claude da `agenthub team post/read` CLI
  komutlarıyla kanala yazıp okuyabilir.

### 5.5 Görünürlük

- Yeni adaptör: `teamAdapter` — her ekip bir Session (`team:<ad>`), olaylar kanal
  satırlarından. Mesajlar ilgili üye run'ının oturumuna da `delegation`/`assistant_msg`
  benzeri `team_msg` olayı olarak bağlanır.
- `EventKind`'e `team_msg` eklenir (mesaj, sahiplenme, arayüz değişikliği, bitti).
- `watch`: ekip olayları `agent → agent: metin` / `agent ⚑ claim src/x.ts` /
  `agent ✓ done: özet` biçiminde; `t` tuşu yalnızca ekip olaylarını gösterir.
- `show`/`log`: ekip altında üyeler, `ask_agent` çocukları üyenin altında.

### 5.6 Kurulum

- `agenthub setup agy`: `agy mcp add agenthub -- <agenthub yolu> mcp` çalıştırır
  (yalnızca kullanıcı onayıyla; önce ne yapacağını yazar). `agenthub setup agy --remove`
  geri alır. OpenCode için kurulum gerekmez (çalıştırma başına enjeksiyon).


### 5.7 Yapımcı kararları (inceleme sonrası)

- **Ekip ömrü:** Her başlatma yeni bir **ekip örneği**dir: `teamId = <ad>-<yyyymmddHHMM>`,
  kanal `teams/<projectDirName>/<teamId>.jsonl` (proje bazlı). `agenthub run --team <ad>`
  aynı projede son 6 saat içinde açık (en az bir üyesi `left` yazmamış) bir örnek varsa
  ona katılır, yoksa yenisini açar; `--team-new` her zaman yenisini açar, `--team-id`
  belirli bir örneğe katılır. Başlangıç bloğu aynı adlı **önceki örneğin** `done`
  özetlerini "geçen sefer" başlığıyla en fazla 5 satır gösterir. Sahiplenmeler ve
  üyelikler yalnızca örnek içinde geçerli; `left` yazmadan çöken üyenin sahiplenmeleri
  TTL dolunca düşer.
- **`ask_agent` izinleri:** Dosyasız (ad-hoc) ekiplerde çağrılabilecekler yalnızca
  **salt okunur** ajanlardır (`opencode:plan`, `agy:flash`, `agy:pro`, API ajanları).
  Yazabilen bir ajan (`opencode:build`, `agy:edit`) yalnızca `agenthub.team.ts`'de
  `managed` listesinde açıkça varsa çağrılabilir; o zaman tam üye olarak katılır ve
  sahiplenme kurallarına uyar. Çocuğun varsayılan zaman aşımı 5 dk (`ask_timeout_minutes`
  ile en fazla 25). Ev sahibi ajanın MCP araç zaman aşımı daha kısaysa: araç
  `{"pending": true, "child_run_id": ...}` döner, çocuk çalışmaya devam eder ve sonucu
  kanala `answer` olayı olarak yazar; ajan onu `team_read` ile alır.
- **Limitler:** Çocuk run, `--parent-run` üzerinden ebeveyn run'ın `parentClaudeSession`
  değerini devralır (kesin bağ); limitler o Claude oturumuna sayılır. `team run`'da bir
  üye limite takılırsa (çıkış 3) o üye atlanır, diğerleri çalışır; özet atlananları listeler.
- **Orkestratörün kimliği:** Claude kanalda `orchestrator` adlı sözde üyedir
  (`agenthub team post <teamId> "<metin>" [--to <ajan>]`, `agenthub team read <teamId>`).
  Ajanlar `to: "orchestrator"` ile yazabilir; bu mesajlar `team status`'ta ayrı bölümde ve
  `agenthub run` çıktısının sonunda `[N mesaj orchestrator'a]` olarak görünür.
- **Kendi kendini kurma (§7):** zorunlu değil, hedef. Plan sırası: önce kanal deposu +
  MCP broker + `run --team` (OpenCode enjeksiyonu) tek ajanla yapılır ve test edilir;
  sonra kalan parçalar (ekip dosyası/`team` komutları, görünürlük, agy kurulumu) gerçek
  bir ekiple yapılır. agy üyeleri yalnızca kullanıcı `agenthub setup agy`'yi onayladıysa
  ekibe katılır; aksi halde o dalgada agy yerine OpenCode kullanılır.

## 6. Yapımcıya bırakılanlar

- MCP JSON-RPC'yi elle mi yazmak, `@modelcontextprotocol/sdk` mi kullanmak.
- Başlangıç bloğunun tam metni (kurallar yukarıdaki maddeleri içermeli).
- `team_read`'in özet biçimi ve boyut sınırları (bağlamı şişirmemeli; vars. 8 KB).
- `.ts` ekip dosyasını yükleme ayrıntıları (Node 24 tip ayıklama yeterli değilse `tsx`).

## 7. Uygulama yaklaşımı

Mevcut orkestrasyon modeliyle: Claude planlar; bağımsız parçalar (kanal deposu + MCP
sunucusu, run entegrasyonu, ekip dosyası + `team` komutları, görünürlük) alt ajanlara
paralel dağıtılır — ve ilk kez **bu özelliğin kendisi kullanılarak** (aynı ekipte).
