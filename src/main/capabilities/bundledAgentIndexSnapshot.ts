import type { AgentIndexCatalogPayload } from '@shared/agentIndex'
import { BUNDLED_AGENTINDEX_BEST_LISTS, BUNDLED_AGENTINDEX_ITEMS } from './bundledAgentIndexCatalog'
import { BUNDLED_AGENTINDEX_MORE_ITEMS } from './bundledAgentIndexMore'
import { BUNDLED_AGENTINDEX_GENERATED_AT, BUNDLED_AGENTINDEX_INSTALL_SPECS } from './bundledAgentIndexSpecs'

export { BUNDLED_AGENTINDEX_GENERATED_AT, BUNDLED_AGENTINDEX_INSTALL_SPECS }

export const BUNDLED_AGENTINDEX_CATALOG: AgentIndexCatalogPayload = {
  schemaVersion: 1,
  generatedAt: BUNDLED_AGENTINDEX_GENERATED_AT,
  items: [...BUNDLED_AGENTINDEX_ITEMS, ...BUNDLED_AGENTINDEX_MORE_ITEMS],
  bestLists: BUNDLED_AGENTINDEX_BEST_LISTS
}
