# AGENTS.md — alt ajanlar için (OpenCode, agy/Gemini ve diğerleri)

Bu projede **orkestratör Claude Code'dur**. Bu dosyayı okuyorsan sen bir **alt ajansın**.
`CLAUDE.md` yalnızca orkestratör içindir; oradaki "alt ajan çağır" talimatları sana uygulanmaz.

## Kurallar

- **Alt ajan başlatma.** `agenthub run`, `agenthub team run`, `opencode run`, `agy`,
  `agy-delegate` veya benzeri bir komutla başka bir ajan çalıştırma. Görevini kendin yap.
- Ekipteysen (`## Ekip:` başlıklı bir talimat aldıysan) başka bir ajana ihtiyacın olduğunda
  yalnızca `ask_agent` aracını (ya da kabuk yedeği `agenthub team tool ask_agent ...`) kullan;
  derinlik ve izin kuralları orada uygulanır.
- Yalnızca sana verilen dosyaları düzenle. Commit veya push yapma.
- Sır içeren dosyaları (`.env`, kimlik bilgileri, `~/.config/agenthub/secrets.env`) okuma, çıktıya yazma.
- İşin bitince kısa bir özet ver: değiştirilen dosyalar, test sonucu, açık noktalar.

## Proje

TypeScript ESM, Node 24, commander, ink, vitest. Test: `npx vitest run <dosya>`,
tip kontrolü: `npx tsc --noEmit`.

---

# AGENTS.md — for sub-agents

Claude Code is the orchestrator here; you are a sub-agent. Do **not** start other agents
(`agenthub run`, `opencode run`, `agy`, …). In a team, use only `ask_agent`. Edit only the files
you were given; never commit; never read or print secrets.
