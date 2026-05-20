import { agentConfigsCol } from '../core/db/mongo.js';
import type { AgentConfig } from '../core/types.js';

// ---------------------------------------------------------------------------
// Get all active agents for a tenant
// ---------------------------------------------------------------------------

export async function getAgentList(tenantId: string): Promise<AgentConfig[]> {
  const col = await agentConfigsCol(tenantId);
  return col
    .find({ active: true }, { projection: { _id: 0 } })
    .sort({ sortOrder: 1, name: 1 })
    .toArray() as Promise<AgentConfig[]>;
}

// ---------------------------------------------------------------------------
// Get single agent config
// ---------------------------------------------------------------------------

export async function getAgentConfig(
  tenantId: string,
  agentId: string,
): Promise<AgentConfig | null> {
  const col = await agentConfigsCol(tenantId);
  return col.findOne({ agentId }, { projection: { _id: 0 } }) as Promise<AgentConfig | null>;
}

// ---------------------------------------------------------------------------
// Save a single agent config (upsert)
// ---------------------------------------------------------------------------

export async function saveAgentConfig(config: AgentConfig): Promise<void> {
  const col = await agentConfigsCol(config.tenantId);
  await col.updateOne(
    { agentId: config.agentId },
    { $set: { ...config, updatedAt: new Date() } },
    { upsert: true },
  );
}

// ---------------------------------------------------------------------------
// Save multiple agent configs
// ---------------------------------------------------------------------------

export async function saveAgentConfigs(configs: AgentConfig[]): Promise<void> {
  await Promise.all(configs.map(saveAgentConfig));
}

// ---------------------------------------------------------------------------
// Delete agent config
// ---------------------------------------------------------------------------

export async function deleteAgentConfig(tenantId: string, agentId: string): Promise<void> {
  const col = await agentConfigsCol(tenantId);
  await col.deleteOne({ agentId });
}

// ---------------------------------------------------------------------------
// Deactivate agent config (soft-remove on integration disconnect)
// ---------------------------------------------------------------------------

/**
 * Flip `active: false` so getAgentList() stops returning this agent —
 * sidebar drops it, chat router rejects it. Preferred over deleteAgentConfig
 * because a subsequent reconnect just flips it back to true via the normal
 * provisioner upsert path, without losing any per-agent config the user
 * might have customised.
 */
export async function deactivateAgentConfig(tenantId: string, agentId: string): Promise<void> {
  const col = await agentConfigsCol(tenantId);
  await col.updateOne(
    { agentId },
    { $set: { active: false, updatedAt: new Date() } },
  );
}
