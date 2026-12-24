# agenthub

Claude Code, OpenCode ve agy (Antigravity / Gemini) için **tek merkezli geçmiş, canlı izleme ve
orkestrasyon** CLI'ı.

- Üç aracın oturumlarını tek bir zaman çizelgesinde ve **çağrı ağacında** gösterir
  (kim kimi çağırdı, ne konuştular).
- Claude Code'u tmux içinde açıp yanına canlı bir **izleme paneli** koyar.
- Claude'un (orkestratör) alt ajanları `agenthub run` ile çağırmasını sağlar; çağrılar kaydedilir,
  ajan başına **not ve limit** uygulanır.
- API anahtarıyla **ek ajanlar** (OpenAI uyumlu, Anthropic) tanımlanabilir.
- Birden fazla ajan bir **ekip kanalı** üzerinden haberleşebilir (dosya sahiplenme, adımlar,
  arayüz değişiklikleri, birbirine soru sorma).

## Gereksinimler

- Node.js **24+**
- tmux (sarmalayıcı ve yan panel için)
- İsteğe bağlı: `claude`, `opencode` (v2.6+), `agy` — hangileri kuruluysa onlar okunur/çağrılır

## Kurulum

```bash
npm install
npm run build
npm link          # global `agenthub` komutu
```

Ekip özelliği için tek seferlik MCP kaydı (isteğe bağlı):

```bash
agenthub setup agy        # agy'ye agenthub MCP sunucusunu global kaydeder
agenthub setup opencode   # bu projenin opencode.json dosyasına ekler (.gitignore'da)
# geri almak için: --remove   ·   önizleme: --dry-run
```

## Günlük kullanım

```bash
agenthub                 # tmux: solda claude, sağda canlı izleme paneli
agenthub -- --resume     # `--` sonrası argümanlar claude'a geçer
```

Durum satırında kısayollar görünür (`--no-hints` ile gizlenir, panel genişliği `--watch-percent`):

| Tuş | İş |
|-----|----|
| `C-b ←/→` | paneller arası geçiş |
| `C-b z` | paneli büyüt / küçült |
| `C-b [` | kaydırma modu (`q` çıkış) |
| `C-b d` | oturumdan ayrıl (arkada çalışmaya devam eder) |

İşi Claude'a anlatman yeterli: işi böler, `agenthub run` ile ajanlara dağıtır, sonucu kendisi
doğrular (bkz. [CLAUDE.md](CLAUDE.md)). Sen yan panelden ne olduğunu izlersin.

### İzleme paneli (`agenthub watch`)

| Tuş | İş |
|-----|----|
| `↑/↓` | olaylarda gezin · `Enter` ayrıntı |
| `f` | kaynak filtresi (claude, opencode, agy, api, team) |
| `c` | Claude'un kendi araç çağrılarını göster/gizle |
| `t` | yalnızca ekip olayları |
| `p` | duraklat / devam · `?` yardım · `q` çıkış |

`--plain` ile Ink olmadan düz metin akışı, `--all-projects` ile tüm projeler.

### Geçmiş

```bash
agenthub log [--since 6h] [--source claude opencode agy api team] [--all-projects]
agenthub show <oturum-id | önek> [--json] [--no-claude-tools]
```

`log` oturumları ve aralarındaki çağrı ağacını, `show` tek bir oturumun ayrıntılı ağacını gösterir.
Diğer araçların veri dizinleri **yalnızca okunur**.

## Alt ajan çağırma

```bash
agenthub run <ajan> [--read-only] [--file <yol>]... [--timeout <ms>] "<görev>"
agenthub run <ajan> --continue <runId> "<devam görevi>"
agenthub run <ajan> --bg "<uzun görev>"       # runId döner
agenthub status [runId]  ·  agenthub result <runId>
agenthub status --prune-stale                 # yarıda kalmış kayıtları kapat
```

Çıkış kodları: `0` başarılı · `1` ajan başarısız / zaman aşımı · `2` ayar hatası ·
`3` limit doldu.

Hazır ajanlar: `opencode:plan`, `opencode:build`, `agy:flash`, `agy:pro`, `agy:edit`
(`agenthub agent list`).

- OpenCode ajanlarından önce OpenCode arka plan servisi kontrol edilir, kapalıysa başlatılır
  (servis olmadan OpenCode modelleri "Model unavailable" verir).
- Alt ajanlar kendi içinden `agenthub run` çağıramaz (sonsuz zincir koruması);
  ekipte bunun yerine `ask_agent` kullanılır. Bilerek gerekiyorsa `AGENTHUB_ALLOW_NESTED=1`.

### Ajan tanımlama, not ve limit

```bash
agenthub agent add                                   # etkileşimli
agenthub agent add --name copilot:build --type opencode \
  --model github-copilot/auto --opencode-agent build --description "Copilot build"
agenthub agent add --name groq --type openai-compatible \
  --base-url https://api.groq.com/openai/v1 --model <model> --api-key-env GROQ_API_KEY
agenthub agent note  <ad> "kota dolunca bunu kullan"
agenthub agent limit <ad> --per-session 5 --per-day 20 [--project]   # --project: yalnızca bu proje
agenthub agent add --name <ad> ... --group <grup>    # aynı gruptaki ajanlar limiti paylaşır
agenthub agent remove <ad>
agenthub sync-claude-md                              # CLAUDE.md'deki otomatik ajan bloğunu yenile
```

Tipler: `opencode`, `agy`, `openai-compatible`, `anthropic`. `--api-key` verilirse anahtar
`~/.config/agenthub/secrets.env` dosyasına (izin 0600) yazılır; `agents.json`, kayıtlar ve çıktılar
anahtar içermez. Notlar ve limitler orkestratör için **yönergedir**; CLAUDE.md'ye otomatik yansır.

## Ekipler

İlişkili dosyalarda paralel çalışan 2+ ajan aynı ekip kanalına katılır:

```bash
agenthub run --team api --role "sunucu" opencode:build "<görev>" &
agenthub run --team api --role "istemci" agy:edit       "<görev>" &
wait
```

Ajanlar kanalda şu araçları kullanır (MCP; MCP görmeyen modeller için
`agenthub team tool <ad> '<json>'` kabuk yedeği):

| Araç | İş |
|------|----|
| `team_read` / `team_post` | mesaj oku / yaz |
| `team_claim` / `team_release` | dosya sahiplen / bırak (tavsiye niteliğinde, süreli) |
| `team_step` | ortak adım hafızasına kayıt |
| `team_interface_change` | arayüz değişikliği duyurusu |
| `team_done` | bitti özeti |
| `ask_agent` | başka bir ajana soru sor (derinlik limitli) |

Kanala yazılan metinlerde API anahtarı / token kalıpları maskelenir.

Ekip dosyasıyla başlatma (`agenthub.team.ts`):

```ts
import { team, agent } from 'agenthub/team';

export default team({
  name: 'adapters',
  maxDepth: 2,
  managed: ['opencode:plan', 'agy:pro'],   // ask_agent ile çağrılabilecekler
  members: [
    agent('opencode:build', { role: 'claude adapter', task: '...', files: ['src/adapters/claude.ts'] }),
    agent('agy:edit',       { role: 'agy adapter',    task: '...', files: ['src/adapters/agy.ts'] }),
  ],
});
```

```bash
agenthub team run [agenthub.team.ts] [--bg]
agenthub team status <teamId|ad>   ·   agenthub team tail <teamId|ad>
agenthub team read <teamId> [--all]
agenthub team post <teamId> "<karar>" [--to <ajan>]   # orkestratör olarak yaz
```

Öneri: ekipleri küçük tut (2–4 ajan) ve yalnızca birbirinden ayrık dosyalarda paralel
yürüyebilen işler için kullan; tek ajanla yapılabilecek iş için ekip kurma.

## Veri konumları

| Ne | Nerede | Ortam değişkeni |
|----|--------|-----------------|
| Çalışma kayıtları | `~/.local/share/agenthub/runs.jsonl`, `runs/<runId>/` | `AGENTHUB_DATA` |
| Ekip kanalları | `~/.local/share/agenthub/teams/<proje>/<teamId>.jsonl` (0600) | |
| Ajan tanımları | `~/.config/agenthub/agents.json` (proje geçersiz kılmaları: `.agenthub/overrides.json`) | `AGENTHUB_HOME` |
| API anahtarları | `~/.config/agenthub/secrets.env` (0600) | |
| Okunan kaynaklar | Claude / OpenCode DB / agy dizinleri | `AGENTHUB_CLAUDE_ROOT`, `AGENTHUB_OPENCODE_DB`, `AGENTHUB_AGY_ROOT` |

## Geliştirme

```bash
npm run build     # tsc → dist/
npm run dev       # izleme modunda derleme
npm test          # vitest
```

Tasarım ve planlar: [`docs/superpowers/`](docs/superpowers/).

## Lisans

MIT
