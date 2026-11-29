import { randomUUID } from 'node:crypto';
import type { PatchnestDatabase } from './db.js';

export type AgentEventLevel = 'info' | 'warning' | 'error';
export type AgentEventCategory = 'agent' | 'configuration' | 'discovery' | 'switch' | 'update';

export interface AgentEventInput {
  at?: string;
  level: AgentEventLevel;
  category: AgentEventCategory;
  code: string;
  message: string;
  targetIp?: string;
}

const maxStoredEvents = 1000;
const eventRetentionMs = 30 * 24 * 60 * 60 * 1000;

export const agentEventCategories: Readonly<Record<string, AgentEventCategory>> = {
  scan_started: 'discovery',
  scan_failed: 'discovery',
  discovery_config: 'configuration',
  auto_snmp: 'discovery',
  switch_poll: 'switch',
  observation_sent: 'discovery',
  observation_failed: 'discovery',
  update_failed: 'update',
};

export function safeAgentEventMessage(value: string): string {
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
  // Diagnostic text from an agent is never meant to contain raw credentials.
  // Drop the whole detail if it looks like a secret, including a URL query or
  // an Authorization header. The event code and target still identify the step.
  return /(?:bearer\s+|authorization\s*[:=]|(?:token|password|passphrase|secret|community|api[_-]?key|private[_ -]?key)\s*[:=]|[?&](?:token|key|secret|password)=|-----BEGIN\s)/i.test(clean)
    ? 'Diagnostic details omitted to protect credentials.' : clean;
}

function pruneAgentEvents(db: PatchnestDatabase, agentId: string): void {
  const oldest = new Date(Date.now() - eventRetentionMs).toISOString();
  db.prepare('DELETE FROM agent_events WHERE agent_id = ? AND received_at < ?').run(agentId, oldest);
  db.prepare(`DELETE FROM agent_events WHERE agent_id = ? AND rowid NOT IN
    (SELECT rowid FROM agent_events WHERE agent_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ?)`)
    .run(agentId, agentId, maxStoredEvents);
}

export function recordAgentEvents(db: PatchnestDatabase, agentId: string, events: AgentEventInput[]): void {
  if (!events.length) return;
  const receivedAt = new Date().toISOString();
  const insert = db.prepare(`INSERT INTO agent_events
    (id,agent_id,at,received_at,level,category,code,message,target_ip)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  for (const event of events) {
    insert.run(randomUUID(), agentId, event.at || receivedAt, receivedAt, event.level,
      event.category, event.code, safeAgentEventMessage(event.message), event.targetIp || null);
  }
  pruneAgentEvents(db, agentId);
}

export function listAgentEvents(db: PatchnestDatabase, agentId: string, limit: number, offset: number): {
  items: Array<Record<string, string | null>>; total: number;
} {
  pruneAgentEvents(db, agentId);
  const total = Number((db.prepare('SELECT COUNT(*) AS n FROM agent_events WHERE agent_id = ?')
    .get(agentId) as { n: number }).n);
  const rows = db.prepare(`SELECT id,at,received_at,level,category,code,message,target_ip FROM agent_events
    WHERE agent_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(agentId, limit, offset) as Array<{ id: string; at: string; received_at: string; level: string;
      category: string; code: string; message: string; target_ip: string | null }>;
  return { total, items: rows.map((row) => ({ id: row.id, at: row.at, receivedAt: row.received_at,
    level: row.level, category: row.category, code: row.code, message: row.message,
    targetIp: row.target_ip })) };
}
