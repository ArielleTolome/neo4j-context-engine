export interface EngineConfig {
  readonly neo4jUrl: string
  readonly neo4jUsername: string
  readonly neo4jPassword: string
  readonly qdrantUrl: string
  readonly qdrantApiKey: string
  readonly openaiApiKey: string
  readonly contextThreshold: number
  readonly freshTailCount: number
  readonly summaryCollection: string
}

export interface AgentMessage {
  role: "user" | "assistant" | "tool"
  content: string | Array<{ type: string; text?: string; [key: string]: unknown }>
  [key: string]: unknown
}

export interface ContextEngineInfo {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly ownsCompaction: boolean
}

export interface BootstrapResult {
  bootstrapped: boolean
}

export interface IngestResult {
  ingested: boolean
}

export interface IngestBatchResult {
  ingestedCount: number
}

export interface AssembleResult {
  messages: AgentMessage[]
  estimatedTokens?: number
  systemPromptAddition?: string
}

export interface CompactResult {
  ok: boolean
  compacted: boolean
  reason?: string
  result?: {
    summary: string
    tokensBefore: number
    tokensAfter: number
  }
}

export interface SubagentSpawnPreparation {
  rollback: () => Promise<void>
}

export type SubagentEndReason = "completed" | "error" | "timeout" | "cancelled"

export interface MessageRecord {
  id: string
  sessionId: string
  agentId: string
  role: string
  content: string
  estimatedTokens: number
  createdAt: string
  seq: number
}

export interface SummaryRecord {
  id: string
  sessionId: string
  agentId: string
  content: string
  estimatedTokens: number
  messageCount: number
  depth: number
  createdAt: string
  qdrantId: string
}
