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
