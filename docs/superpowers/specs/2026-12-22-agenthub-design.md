# agenthub — Tasarım

Tarih: 2026-12-22 · Durum: kullanıcı onayı bekliyor

## 1. Amaç ve neden

Kullanıcı bu projede Claude Code'u **ana orkestratör** olarak kullanıyor; Claude alt
ajanları (OpenCode, Antigravity/agy, ileride API anahtarlı ek ajanlar) çağırıyor.
Şu an bu ajanların ne yaptığı üç ayrı yerde, üç ayrı formatta saklanıyor ve kimin kimi
çağırdığı hiçbir yerde birleşik görünmüyor.

`agenthub` bir CLI'dır:
1. Üç aracın konuşma geçmişini **tek bir zaman çizelgesi / çağrı ağacı** halinde gösterir
   (kim kimi çağırdı, hangi görevi verdi, ne cevap döndü, hangi araçları kullandı).
2. İsteğe bağlı olarak `claude`'u bir tmux oturumunda **sarmalar**: solda gerçek
   `claude`, sağda ajan etkinliğinin canlı akışı, altta kısayol ipuçları.
3. Claude'un ek ajanları **tek bir komutla** (`agenthub run`) çağırmasını sağlar; bu
   sayede çağrı ilişkileri kesin kaydedilir ve kullanıcının koyduğu kullanım kuralları
   (ör. oturum başına limit) uygulanır.
4. Kullanıcının **API anahtarıyla** yeni ajanlar tanımlamasını sağlar.

Başarı: kullanıcı bir Claude oturumu sırasında sağ panelde alt ajanların ne yaptığını
canlı görür; oturum bittikten sonra `agenthub log` ile tüm çağrı ağacını tek ekranda
okuyabilir; yeni bir API ajanı ekleyip Claude'un onu kurallara uyarak kullandığını görür.

## 2. Hedefler / hedef dışı / anti-hedefler

**Hedefler**
- Claude Code, OpenCode, agy geçmişlerini salt okunur okuyup normalize etmek.
- Birleşik görünüm: liste → oturum ağacı → olay detayı.
- Canlı izleme (`watch`): yeni olayları sürekli akıtma.
- tmux sarmalayıcı + görünür kısayol ipuçları (kullanıcı kısayolları ezberlemedi).
- `agenthub run`: opencode / agy / API ajanlarını tek arayüzle çağırma, çağrı kaydı,
  limit uygulama.
- `agenthub agent add|list|remove|note`: API ajanı tanımlama ve not/kural ekleme;
  kurallar `CLAUDE.md`'ye otomatik yansır.

**Hedef dışı (bu sürümde yok)**
- Web arayüzü, uzak sunucu, birden fazla makine.
- Geçmişi düzenleme/silme.
- Claude Code dışındaki orkestratörleri sarmalama.
- Ajanlar arası otomatik iş akışı motoru (orkestrasyon kararlarını Claude verir).

**Anti-hedefler (çalışsa bile başarısızlık sayılır)**
- Claude aboneliğinin OAuth/oturum token'ını okuyup kendi Claude API çağrılarımızı
  yapmak veya Claude Code istemcisini taklit etmek (kullanım koşulları riski).
- `claude`'un girdisine/çıktısına müdahale etmek, ekranını yeniden çizmek.
- Üç aracın kendi veri dosyalarına **yazmak** (veritabanlarını kilitlemek, bozmak).
- API anahtarlarını düz metin olarak config'e veya loglara yazmak.

## 3. Kısıtlar ve mevcut durum (doğrulanmış, 2026-12-22)

- Ortam: WSL2 Linux, Node v24.20.0, npm, tmux mevcut. `sqlite3` CLI yok (Node'un
  yerleşik `node:sqlite` modülü kullanılacak).
- **Claude Code**: `~/.claude/projects/<proje-yolu-tireli>/<session-id>.jsonl`.
  Satır tipleri arasında `user`, `assistant`, `system`, `attachment` ve birçok iç
  kayıt tipi var (ör. `api-request`, `file-history-*`); sadece konuşmayla ilgili
  tipler kullanılacak, bilinmeyen tipler yok sayılacak. Alt ajan (Agent aracı)
  transkriptleri `<session-id>/subagents/` altında ayrı dosyalar.
- **OpenCode v2.6.6**: `~/.local/share/opencode/opencode.db` (SQLite, WAL).
  Tablolar: `session_v2` (id, parent_id, directory, title, agent, model, tokens_*,
  cost, time_*), `session_message` (session_id, type, seq, data JSON),
  `session_part` (message_id, session_id, ordinal, type, call_id, data JSON).
- **agy (Antigravity CLI)**: `~/.gemini/antigravity-cli/conversations/<uuid>.db`
  (konuşma başına SQLite). Tablolar: `trajectory_meta`, `steps` (idx, step_type,
  status, has_subtrajectory, metadata, step_payload, step_format, ...),
  `gen_metadata`, `parent_references`.
  `step_payload` formatı (`step_format`) henüz incelenmedi — planın ilk işi.
- Bu formatların hiçbiri resmî/kararlı bir API değil; sürüm güncellemelerinde
  değişebilir. Her okuyucu (adapter) izole olmalı ve tanımadığı kaydı atlayıp
  uyarı vermeli, çökmemeli.
- OpenCode MCP köprüsü v2 ile uyumsuz; OpenCode `opencode run` CLI ile çağrılıyor
  (bkz. `CLAUDE.md`).
- GitHub Copilot (OpenCode üzerinden): yalnızca `github-copilot/auto` çalışıyor.

## 4. Değerlendirilen yaklaşımlar

**Canlı görünüm**
- **A) tmux bölmesi — SEÇİLDİ.** `agenthub` bir tmux oturumu açar: sol panel `claude`,
  sağ panel `agenthub watch`, alt satırda kısayol ipuçları. Claude'a dokunulmaz,
  kullanım koşulları açısından en temiz, en az kod.
- B) Kendi PTY tabanlı TUI'miz (claude'u sanal terminalde gömmek). Reddedildi:
  render/resize/renk sorunları, her Claude Code güncellemesinde kırılma riski.
- C) Sadece ayrı pencerede `watch`. A'nın içinde zaten var (`watch` bağımsız çalışır).

Kullanıcı A'yı seçti ve ilk günler için **kısayolların görünür olmasını** istedi.

**Çağrı ilişkisi (kim kimi çağırdı)**
- `agenthub run` üzerinden yapılan çağrılar kendi kayıt dosyasına yazılır
  (kesin bağ). Doğrudan `opencode run` / `agy-delegate` çağrıları ise Claude
  JSONL'deki Bash aracı çağrısı ile alt oturumun dizin + zaman penceresi
  eşleştirilerek **tahmini** bağlanır ve arayüzde "tahmini" olarak işaretlenir.

**Ajan çağırma arayüzü**
- Bash üzerinden `agenthub run` — SEÇİLDİ (OpenCode MCP köprüsü deneyimi: ara katman
  kırılgan; CLI hem Claude'un kullanımı hem kayıt için en basit yol).
- Kendi MCP sunucumuz: ileride eklenebilir, bu sürümde yok.

## 5. Kullanıcının kararları

- Canlı görünüm: tmux (A), kısayol ipuçları ekranda görünür.
- API anahtarlı ek ajanları **Claude orkestratör olarak** çağırır (OpenCode/agy gibi).
- Kullanıcı her ajana not/kural ekleyebilir (ör. "oturum başına en fazla N çağrı");
  bu kurallar `CLAUDE.md`'ye eklenir.
- Limitler **yönerge** niteliğindedir: `agenthub run` uygular, ama doğrudan
  `opencode run` / `agy-delegate` çağrılarını engelleyen hook **yok**; kurallara uymak
  Claude'a kalır.
- Ajanlar **global** tanımlanır; her proje kendi `CLAUDE.md`'sine yansıtır ve isterse
  limitleri proje bazında ezebilir.

## 6. Tasarım

### 6.1 Komutlar

| Komut | Ne yapar |
|-------|----------|
| `agenthub` | tmux oturumu `agenthub-<proje>` açar/bağlanır: sol `claude` (argümanlar aktarılır), sağ `agenthub watch`, alt durum satırında kısayollar |
| `agenthub log [--since 1d] [--source claude,opencode,agy,api] [--project .]` | Son oturumları tek listede gösterir; seçilen oturumun çağrı ağacını açar (etkileşimli) |
| `agenthub show <id>` | Bir oturumun tüm ağacını etkileşimsiz düz metin olarak yazar (pipe/grep için) |
| `agenthub watch [--project .]` | Yeni olayları canlı akıtır (sağ panel) |
| `agenthub run <ajan> [--read-only] [--continue <runId>] [--bg] "<görev>"` | Ajanı çağırır, sonucu stdout'a yazar, çağrıyı kaydeder, limitleri uygular. `--continue`: önceki bir çağrının alt oturumuna (opencode `--session`) devam eder, bağlamı korur. `--bg`: arka planda başlatır, `runId` döner |
| `agenthub status [runId]` / `agenthub result <runId>` | Arka plan çağrılarının durumu / sonucu (Bash aracının 10 dk sınırı için; *yapımcı kararı*) |
| `agenthub agent add` | Etkileşimli: ad, sağlayıcı tipi, base URL, model, anahtarın ortam değişkeni adı, açıklama, notlar, limitler |
| `agenthub agent list / remove <ad> / note <ad> "<not>" / limit <ad> --per-session N` | Ajan yönetimi |
| `agenthub sync-claude-md` | `CLAUDE.md`'deki otomatik ajan bölümünü yeniden üretir (agent komutları bunu otomatik çağırır) |

### 6.2 Birleşik olay modeli

Her kaynak aşağıdaki ortak modele çevrilir:

- **Session**: `{id, source: claude|opencode|agy|api, parentId?, linkKind: exact|inferred|none, project, title, agent, model, startedAt, endedAt, tokens?, cost?}`
- **Event**: `{sessionId, ts, kind: user_msg|assistant_msg|tool_call|tool_result|delegation|error, actor, summary (tek satır), body (tam metin, isteğe bağlı), toolName?, callId?}`

Görünüm, `parentId` üzerinden ağaç kurar. `delegation` olayı, çağrıyı yapan oturumdaki
olaydır ve alt oturuma bağlanır.

### 6.3 Okuyucular (adapter'lar)

Her kaynak için bir adapter: `listSessions(filter)`, `readEvents(sessionId)`,
`watch(callback)`.
- Claude: JSONL dosyalarını okur; `watch` dosya sonuna eklenenleri izler
  (dosya boyutu/offset takibi). Ana oturum + `subagents/` alt transkriptleri
  (Agent aracı çağrıları exact bağlanır).
- OpenCode: SQLite'ı **salt okunur** açar (`mode=ro`), WAL'a saygılı; `watch`
  `time_updated` / `seq` üzerinden periyodik (≈1 sn) sorgular.
- agy: `conversations/*.db` dosyalarını salt okunur açar; yeni dosya ve yeni `steps`
  satırlarını periyodik izler.
- API ajanları: `agenthub run`'ın kendi kayıtlarından okunur.

### 6.4 `agenthub run` ve kayıt

- Kayıt dosyası: `~/.local/share/agenthub/runs.jsonl` (kullanıcı başına, projeler
  `cwd` ile ayrılır). Her çağrı: `{runId, ts, cwd, agent, parentClaudeSession, task,
  childSource, childSessionId, status, durationMs, tokens?}`.
- `parentClaudeSession`: Claude Code'un Bash aracı `CLAUDE_CODE_SESSION_ID` ortam
  değişkenini veriyor (doğrulandı, 2026-12-22). Varsa bu kullanılır (kesin bağ);
  yoksa aynı projede en son aktif Claude JSONL dosyası (tahmini bağ).
  *(Yapımcı kararı)* `perSession` bütçesi bu kimliğe göre sayılır: `--resume` aynı
  kimliği sürdürürse aynı bütçe; yeni kimlik = yeni bütçe. Claude'un kendi Agent
  aracı alt ajanları ebeveyn oturumun bütçesini paylaşır (aynı env değişkeni).
- `childSessionId`: opencode için `--format json` çıktısından / DB'den, agy için
  yeni oluşan konuşma dosyasından tespit edilir.
- Ajan tipleri:
  - `opencode` (ör. `opencode:plan`, `opencode:build`, model opsiyonel) → `opencode run`
    *(Yapımcı kararı)* opencode ve agy de `agents.json`'da yerleşik kayıt olarak bulunur;
    kullanıcı onlara da `agent note/limit` ile not ve limit koyabilir. `opencode:plan`
    ve `opencode:build` ayrı kayıtlardır (ayrı bütçe); tek bütçe isteniyorsa ortak
    `group` alanı ile birleştirilebilir.
  - `agy` (tier/mode seçenekleri) → `agy-delegate`
  - `openai-compatible` → `/v1/chat/completions` (base URL + model + anahtar env)
  - `anthropic` → Messages API (kullanıcının **kendi API anahtarıyla**; abonelik
    token'ı değil)
- API ajanları bu sürümde **tek dönüşlü, araçsız**: görev metni (+ `--file` ile
  verilen dosyaların içeriği) gider, metin cevap döner. Dosya düzenlemez.
- Limitler (yönerge; `run` dışındaki çağrılar engellenmez): `perSession` (aynı parent Claude oturumu içinde en fazla N çağrı),
  opsiyonel `perDay`. Limit dolunca `run` sıfırdan farklı kodla çıkar ve
  açıklayıcı mesaj yazar (Claude bunu görür ve başka ajana düşer).

### 6.5 Ajan tanımları ve CLAUDE.md

- Ajan kayıtları **global**: `~/.config/agenthub/agents.json` (anahtar içermez;
  yalnızca `apiKeyEnv` adı). Proje bazında ezme: proje kökünde opsiyonel
  `.agenthub/overrides.json` (yalnızca `notes`/`limits`/`disabled` alanları).
  `agent note/limit` varsayılan olarak globali değiştirir; `--project` ile
  proje ezmesine yazar. Anahtar değerleri kullanıcının ortamında veya
  `~/.config/agenthub/secrets.env` (izin 600, repoya girmez) dosyasında.
- `agents.json` kaydı örneği:
  `{name, type, baseUrl?, model, apiKeyEnv?, description, notes: [..], limits: {perSession?, perDay?}}`
- `CLAUDE.md` içinde işaretli bir blok:
  `<!-- agenthub:agents:start -->` … `<!-- agenthub:agents:end -->`.
  Bu blok global kayıtlar + proje ezmelerinden üretilir: ajan adı, ne için, nasıl çağrılır
  (`agenthub run <ad> ...`), kullanıcının notları ve limitleri. Blok dışındaki
  `CLAUDE.md` içeriğine dokunulmaz.
- `CLAUDE.md`'nin elle yazılmış kısmı da güncellenecek: Claude alt ajanları
  mümkün olduğunda `agenthub run` ile çağırır.

### 6.6 tmux sarmalayıcı ve kısayol ipuçları

Görünüm taslağı:

```
┌──────────────── claude ────────────────┬──────── agenthub watch ────────┐
│                                         │ 18:42 claude  → opencode:plan  │
│  (gerçek claude arayüzü, dokunulmamış)  │   "repo yapısını özetle"        │
│                                         │ 18:42 opencode  read src/…     │
│                                         │ 18:43 opencode  ✓ özet (412 tk)│
│                                         │ 18:43 claude  → agy (flash)    │
│                                         │ 18:44 agy  write tests/…  ⏳   │
├─────────────────────────────────────────┴────────────────────────────────┤
│ Ctrl-b ←/→ panel değiştir · Ctrl-b z büyüt · Ctrl-b [ kaydır (q çık) ·    │
│ Ctrl-b d ayrıl · agenthub log: geçmiş · ? yardım                          │
└───────────────────────────────────────────────────────────────────────────┘
```

- tmux'un durum satırı (status line) kısayol ipuçlarını gösterir; ipuçları
  `--no-hints` veya config ile kapatılabilir.
- Sağ panel genişliği varsayılan %35; config ile ayarlanabilir.
- `agenthub` tekrar çalıştırılırsa mevcut oturuma bağlanır.
- Kullanıcının kendi `~/.tmux.conf`'u değiştirilmez; ayarlar yalnızca bu oturuma
  uygulanır.
- *(Yapımcı kararı)* `watch` varsayılan olarak delegasyonları ve alt ajan etkinliğini
  gösterir; Claude'un kendi araç çağrıları (Read/Edit/Bash) soluk renkte gösterilir ve
  `c` tuşuyla gizlenip açılabilir.
- `watch` paneli içinde: `↑/↓` gezin, `Enter` olay detayı, `f` kaynak filtresi,
  `p` duraklat, `?` yardım — bunlar da panelin alt satırında görünür.

### 6.7 Etkileşimli görünüm (`log`)

- Sol: oturum listesi (kaynak rengi, başlık, ajan/model, süre, token).
- Sağ/alt: seçili oturumun ağacı; alt oturumlar girintili, tahmini bağlar `~` ile işaretli.
- Renkler: claude turuncu, opencode mavi, agy yeşil, api mor (renk körlüğü için
  ayrıca kaynak etiketi metin olarak yazılır).

## 7. Yapımcıya bırakılanlar

- TUI kütüphanesi (ör. Ink veya blessed), argüman ayrıştırıcı, test çatısı seçimi.
- Proje iç dosya düzeni, paketleme (`npm link` ile global `agenthub` komutu yeterli).
- Tahmini eşleştirme için zaman penceresi değerleri.
- agy `step_payload` çözümleme ayrıntıları (önce formatı incele).
- Claude JSONL'de hangi iç kayıt tiplerinin gösterileceği (konuşma + araç çağrıları
  zorunlu; gerisi isteğe bağlı).

## 8. Uygulama yaklaşımı (orkestrasyon)

Proje `CLAUDE.md`'deki orkestratör modeline göre yapılır: Claude planlar ve doğrular;
bağımsız parçalar (ör. üç adapter) alt ajanlara paralel dağıtılır; her parça testle
doğrulanır, Claude testleri kendisi çalıştırır.
