import type { TeamState } from './channel.js';

export interface PreambleManagedAgent { name: string; description: string }

export function buildPreamble(
  state: TeamState,
  me: { runId: string; agent: string; role?: string },
  opts: { previous: string[]; managed: PreambleManagedAgent[]; hasTools: boolean },
): string {
  const lines: string[] = [];
  lines.push(`## Ekip: ${state.teamId}`);
  lines.push(`Senin run_id: ${me.runId}`);
  lines.push(`Ajan: ${me.agent}`);
  if (me.role) lines.push(`Rol: ${me.role}`);

  lines.push('', '### Üyeler');
  if (state.members.length === 0) lines.push('- Henüz üye yok');
  for (const m of state.members) {
    const taskSummary = m.task ? m.task.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    lines.push(`- ${m.agent}${m.role ? ` (${m.role})` : ''}: ${taskSummary}${m.leftAt ? ' [left]' : ''}`.trim());
  }

  lines.push('', '### Aktif sahiplenmeler');
  if (state.claims.length === 0) lines.push('- Yok');
  for (const c of state.claims) lines.push(`- ${c.agent}: ${c.path}${c.note ? ` — ${c.note}` : ''}`);

  lines.push('', '### Son mesajlar');
  const messages = state.events.filter((e) => e.kind === 'message').slice(-20);
  if (messages.length === 0) lines.push('- Yok');
  for (const e of messages) {
    const destination = e.to ? ` → ${e.to}` : '';
    lines.push(`- ${e.agent}${destination}: ${e.text ?? ''}`);
  }

  lines.push('', '### Üyelerin son adımları');
  const stepped = state.members.filter((m) => m.lastStep);
  if (stepped.length === 0) lines.push('- Yok');
  for (const m of stepped) lines.push(`- ${m.agent}: ${m.lastStep}`);

  if (opts.previous.length > 0) {
    lines.push('', '### Geçen sefer');
    for (const p of opts.previous) lines.push(`- ${p}`);
  }

  lines.push('', '### Çağırabileceğin ajanlar (ask_agent)');
  if (opts.managed.length === 0) lines.push('- Yok');
  else for (const a of opts.managed) lines.push(`- ${a.name}: ${a.description}`);

  lines.push('', '### Ekip kuralları');
  if (!opts.hasTools) {
    lines.push('- Araçların yok; yalnızca bu bilgiyi kullan.');
  } else {
    lines.push('- İşe başlamadan önce team_read çağır.');
    lines.push('- Düzenleyeceğin dosyaları team_claim ile sahiplen.');
    lines.push('- Başkasının sahiplendiği dosyaya dokunmadan önce team_post ile ona yaz ve team_read ile yanıta bak (bekleme zorunlu değil).');
    lines.push('- Herkese açık bir arayüzü değiştirince team_interface_change çağır.');
    lines.push('- Her anlamlı adımdan sonra team_step, bitince team_done çağır.');
    lines.push('- agenthub.team_* MCP araçlarını göremiyorsan aynısını kabuktan çağır: `agenthub team tool <araç> \'<json argümanlar>\'` (ör. `agenthub team tool team_post \'{"text":"..."}\'`); run_id ortamdan alınır, gerekirse `--run-id <senin run_id>` ekle.');
  }

  return `${lines.join('\n')}\n---\n`;
}
