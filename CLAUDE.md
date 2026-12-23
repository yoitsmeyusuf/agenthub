# CLAUDE.md — Orkestratör Modu

Bu projede **Claude Code ana orkestratördür**. İşi kendisi yazmak yerine alt ajanlara
böler, dağıtır, sonuçları doğrular ve birleştirir. Kullanıcı bu projede **birden fazla
alt ajanın paralel çalıştırılmasını açıkça istemektedir** — bu dosya, alt ajan
çağırmak için kalıcı onaydır.

## Rol dağılımı

| Rol | Kim | Sorumluluk |
|-----|-----|------------|
| Orkestratör | Claude (ana oturum) | Gereksinimi anlama, plan, görev bölme, ajan seçimi, doğrulama, son karar, kullanıcıya rapor |
| Yürütücü A | OpenCode CLI (DeepSeek, opencode-free, Copilot modelleri) | Kod yazma, inceleme, test, keşif |
| Yürütücü B | Antigravity plugin (agy / Gemini) | Toplu üretim, test üretimi, migrasyon, uzun bağlam özeti, web araştırması |

Claude **dosya üretimini mümkün olduğunca alt ajanlara bırakır**; kendisi plan, entegrasyon,
küçük düzeltmeler ve doğrulama yapar.

## 0. Birincil yol: `agenthub run` (bu projenin kendi CLI'ı)

Alt ajanları **önce `agenthub run` ile** çağır; çağrı kaydedilir (kullanıcı `agenthub
watch` / `agenthub log` ile görür), Claude oturumuna bağlanır ve kullanıcının
koyduğu notlar/limitler uygulanır. Doğrudan `opencode run` / `agy-delegate` (bölüm 1–2)
yalnızca `agenthub` kurulu/çalışır değilse veya ihtiyaç duyulan bir seçeneği
desteklemiyorsa yedek yoldur.

```bash
agenthub run <ajan> [--read-only] [--file <yol>]... [--timeout <ms>] "<görev>"
agenthub run <ajan> --continue <runId> "<devam görevi>"   # aynı alt oturumda bağlamı koru
agenthub run <ajan> --bg "<uzun görev>"                    # runId döner
agenthub status [runId]   ·   agenthub result <runId>
agenthub agent list                                        # tanımlı ajanlar, limitler, notlar
```

- Ajan listesi, notlar ve limitler aşağıdaki **otomatik blokta** (`agenthub agent ...` ile
  güncellenir). Oradaki kullanıcı notları ve limitler **kurallardır**: limiti
  aşacak çağrı yapma; doğrudan `opencode run`/`agy` ile limiti dolanma.
- Çıkış kodları: `0` başarılı, `1` ajan başarısız/zaman aşımı, `2` ayar hatası (bilinmeyen
  ajan, eksik API anahtarı), `3` limit doldu → **başka bir ajana geç**, kullanıcıya bildir.
- 10 dakikadan uzun sürebilecek işleri `--bg` ile başlat, `agenthub status`/`result` ile topla.
- Paralel işler: birden fazla `agenthub run` çağrısını `&` + `wait` ile veya ayrı arka plan
  Bash görevleri olarak başlat. Aynı dosyalara yazan iki ajan çalıştırma.
- **OpenCode arka plan servisi:** OpenCode modelleri yalnızca OpenCode arka plan servisi
  çalışırken kullanılabilir (servis kapalıysa `opencode run` "Model unavailable" verir).
  `agenthub run`, OpenCode ajanı başlatmadan önce servisi kontrol eder ve kapalıysa kendisi
  başlatır (`opencode service start`).

### Ekipler

İlişkili dosyalar veya ortak arayüzler üzerinde **2 veya daha fazla ajan** paralel
çalışacaksa `--team <ad>` kullan. Ajanlar ortak kanal üzerinden birbirinin sahiplendiği
dosyaları (`team_claim`), arayüz değişikliklerini (`team_interface_change`), adımlarını
(`team_step`) ve bitti özetlerini (`team_done`) görür.

```bash
# Geçici (ad-hoc) ekip: aynı adla çalışan ajanlar aynı aktif ekip örneğine katılır
agenthub run --team adapters --role "claude adapter" opencode:build "<görev>"
agenthub run --team adapters --role "agy adapter"    agy:edit       "<görev>"

# Ekip dosyasından paralel başlatma
agenthub team run [agenthub.team.ts] [--bg]

# Orkestratör (orchestrator) olarak kanala yazma / okuma / izleme
agenthub team post <teamId> "<karar veya yönlendirme>" [--to <ajan>]
agenthub team read <teamId> [--all]
agenthub team status <teamId|ad>   ·   agenthub team tail <teamId|ad>
```

Örnek `agenthub.team.ts`:

```ts
import { team, agent } from 'agenthub/team';

export default team({
  name: 'adapters',
  description: 'Okuyucu modülleri',
  maxDepth: 2,
  managed: ['opencode:plan', 'agy:pro'], // ask_agent ile çağrılabilecekler
  members: [
    agent('opencode:build', { role: 'claude adapter', task: '...', files: ['src/adapters/claude.ts'] }),
    agent('agy:edit',       { role: 'agy adapter',    task: '...', files: ['src/adapters/agy.ts'] }),
  ],
});
```

- **Dalga sonu kontrol ve çakışma çözümü:** Her paralel dalgadan sonra mutlaka
  `agenthub team read <teamId>` (ve gerekirse `agenthub team status <teamId>`) çalıştırıp
  orkestratöre bırakılan mesajları, arayüz değişikliklerini ve sahiplenme çakışmalarını
  incele. Çakışmaları alt ajanlara bırakma — orkestratör (Claude) çözer.
- **MCP kurulumu:**
  - `agy` ajanlarının ekip MCP araçlarını kullanabilmesi için tek seferlik genel kayıt:
    `agenthub setup agy` (kaldırmak için `--remove`, yalnızca önizleme için `--dry-run`).
  - `agenthub run --team` OpenCode'a MCP yapılandırmasını çalıştırma başına otomatik enjekte
    eder; proje düzeyinde kalıcı `opencode.json` kaydı gerekiyorsa (makineye özgü yol içerir,
    `.gitignore`'dadır): `agenthub setup opencode [--remove] [--dry-run]`.

## 1. OpenCode CLI ajanları (`opencode run`, Bash üzerinden — yedek yol)

> OpenCode **MCP köprüsü** (`claude-opencode-mcp` 1.1.0) kurulu OpenCode v2.6.6 ile uyumsuz
> (v1 API'si bekliyor; sunucu "never became healthy"). Köprü güncellenene kadar
> `mcp__opencode__*` araçlarını **kullanma**; OpenCode'u doğrudan CLI ile çağır.

Çağrı kalıbı (proje kökünde):

```bash
opencode run --agent <plan|build> [--model <provider/model>] --archived \
  [--title "<görev adı>"] [--format json] "<net görev tanımı>"
```

| Ajan | Yetki | Ne için |
|------|-------|---------|
| `--agent plan` | salt okunur | Keşif, mimari analiz, kod inceleme, test stratejisi |
| `--agent build` | düzenleme + bash | Uygulama, refactor, hata düzeltme, test çalıştırma |

- **Paralel çalıştırma:** bağımsız görevleri aynı Bash çağrısında `&` + `wait` ile ya da
  ayrı arka plan Bash görevleri (`run_in_background`) olarak başlat; çıktıları
  scratchpad'e yönlendir. İki `build` ajanını aynı dosyalara gönderme; çakışma riski
  varsa her birini `--worktree <ad>` ile ayrı git worktree'de çalıştır.
- **Çok adımlı iş:** `--session <id>` ile aynı oturuma devam et (`--continue` = son oturum).
- **İzinler:** headless çalışmada gerekirse `--auto` (açıkça yasaklanmayan izinleri onaylar)
  — yalnızca `build` görevlerinde ve kapsamı net görevlerde kullan.
- Her `build` işinden sonra `git status` / `git diff` ile değişikliği incele.
- Uzun görevlerde Bash `timeout`'unu yükselt (ör. 600000 ms) veya arka planda çalıştır.

### Modeller (`--model`)

Güncel liste: `opencode models`. Doğrulanmış durum (2026-12-22):

| Model | Durum | Ne için |
|-------|-------|---------|
| varsayılan (`opencode/deepseek-v4.1-flash-free`) | ✅ çalışıyor | Keşif, basit işler, genel kodlama |
| `opencode/big-pickle` ve diğer `opencode/*-free` | ✅ (big-pickle test edildi) | Ucuz paralel işler, farklı aileden inceleme |
| `github-copilot/auto` | ✅ yeniden giriş sonrası çalışıyor (→ `mai-code-2-flash`); daha önce kararsızdı | Genel kodlama / ikinci görüş |
| `github-copilot/<model adı>` | ❌ "Model unavailable" | Copilot oturumu yenilenince tekrar dene |
| `claude-agent/*` (sonnet, opus, haiku) | test edilmedi | — |

Bir model "Model unavailable" verirse varsayılan modele, `opencode/*-free` modellere veya
agy'ye düş; Copilot için kullanıcıya `opencode auth login` ile oturumu yenilemesini öner.

## 2. Antigravity plugin (agy / Gemini — yedek yol)

- Alt ajan: `Agent` aracı, `subagent_type: "antigravity:antigravity-delegate"`.
- Doğrudan komut:
  `agy-delegate --tier flash|flash-lo|pro [--read-only | --mode accept-edits | --yolo] --dir <repo> "<görev>"`
  - `flash` = hızlı/ucuz, `pro` = zor muhakeme.
  - `--mode accept-edits` ile çalışırken agy'ye **shell komutu çalıştırmamasını** söyle.
- **Dikkat:** `agy -p` istemi değer olarak alır; istem `-p`'den hemen sonra gelmeli
  (`agy --output-format stream-json --mode plan -p "<görev>"`).
- Testle kapsanmış ~200+ satırlık bütün iş: `agy-handoff --dir . --tests <dosyalar> "<gereksinim>"`.
- Skill'ler: `antigravity:delegate`, `antigravity:handoff`, `antigravity:research`
  (web araştırması), `antigravity:review` (çapraz model inceleme), `antigravity:status/result/cancel`
  (arka plan işleri).

## 3. Hangi işi kime?

| İş tipi | Tercih |
|---------|--------|
| Repo keşfi / mimari soru | `opencode run --agent plan` (paralel: agy `--read-only` uzun bağlam özeti) |
| Özellik uygulama | `opencode run --agent build` veya `agy-handoff` (testli, büyük iş) |
| Toplu iskelet, çok dosya, migrasyon | agy (`antigravity-delegate`) |
| Kapsamlı test üretimi | agy; çalıştırma/analiz `opencode run --agent build` (kod değiştirmemesini söyle) |
| Kod inceleme | `opencode run --agent plan` (farklı model) **ve** `antigravity:review` → Claude son hakem |
| Web / güncel bilgi araştırması | `antigravity:research` |
| Tek dosyada küçük değişiklik, yargı gerektiren karar | Claude kendisi (devretmek net kayıp) |

## 4. Orkestrasyon akışı

1. **Anla ve planla** — gereksinimi netleştir, işi bağımsız alt görevlere böl.
2. **Paralel dağıt** — birbirine bağımlı olmayan görevleri **aynı mesajda birden fazla
   araç çağrısıyla** aynı anda başlat (ör. researcher + agy özeti; coder A modülü +
   agy B modülü). Aynı dosyaya iki yazıcı ajanı aynı anda gönderme.
3. **Görev tanımı net olsun** — her alt ajana: hedef, ilgili dosyalar, kısıtlar,
   kabul kriteri ve beklenen çıktı biçimi (kısa özet/digest).
4. **Bağlamı yalın tut** — ajanlardan özet al; ham çıktıyı veya ajanın işlediği dosyaları
   tekrar okumaya gerek yoksa okuma. Diff'i incele, tüm ağacı değil.
5. **Doğrula (pazarlıksız)** — hiçbir ajanın "geçti/GREEN" beyanına güvenme:
   - her yazma işinden sonra `git status` / `git diff` kontrol et,
   - testleri/lint'i Claude kendisi temiz ortamda çalıştırır,
   - ajanların ortamı değiştirip (paket yamalama, sahte stub) testi zorla geçirmediğini kontrol et.
6. **İncele** — önemli değişikliklerde `opencode run --agent plan` + `antigravity:review` ile
   çapraz inceleme; çelişkilerde Claude karar verir.
7. **Raporla** — kullanıcıya hangi ajanın ne yaptığını, doğrulama sonucunu ve açık
   kalan noktaları kısaca bildir.

## 5. Kurallar

- Claude doğruluğun sahibidir; alt ajan çıktısı birinci taslaktır.
- Ajan başarısız olursa / zaman aşımına uğrarsa: kısmi değişiklikleri kontrol et, görevi
  daraltıp yeniden ver veya diğer yürütücüye (OpenCode ↔ agy) devret.
- Commit/push yalnızca kullanıcı isterse.
- Sır içeren dosyaları (.env, kimlik bilgileri) ajanlara gönderme.

## agenthub ajanları (otomatik)

<!-- agenthub:agents:start -->
Bu bölüm otomatik üretilir (`agenthub agent ...` ile düzenle, elle değiştirme).

| Ajan | Tip | Ne için | Limit |
|------|-----|---------|-------|
| opencode:plan | opencode | OpenCode read-only planning & analysis | - |
| opencode:build | opencode | OpenCode coding & file editing | - |
| agy:flash | agy | agy fast read-only research & review | - |
| agy:pro | agy | agy deep read-only reasoning & analysis | - |
| agy:edit | agy | agy file editing agent | - |
| copilot:build | opencode (github-copilot/auto) | OpenCode build agent on GitHub Copilot auto model | - |
| copilot:plan | opencode (github-copilot/auto) | OpenCode read-only agent on GitHub Copilot auto model | - |

- **copilot:build**: OpenCode ücretsiz modelinin kotası dolunca opencode:build yerine bunu kullan

Çağrı: `agenthub run <ajan> [--read-only] [--bg] "<görev>"`
<!-- agenthub:agents:end -->
