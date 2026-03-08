import { randomUUID } from "node:crypto"
import type { Driver } from "neo4j-driver"
import type {
  EngineConfig,
  AgentMessage,
  ContextEngineInfo,
  BootstrapResult,
  IngestResult,
  IngestBatchResult,
  AssembleResult,
  CompactResult,
  SubagentSpawnPreparation,
  SubagentEndReason,
  MessageRecord,
} from "./types.js"
import {
  getDriver,
  closeDriver,
  createConstraintsAndIndexes,
  ensureSessionNode,
  getNextSeq,
  createMessageNode,
  getSessionMessages,
  getUnsummarizedMessages,
  createSummaryNode,
  getLatestSummary,
  getSessionTokenEstimate,
  createSpawnedRelationship,
  deleteSpawnedRelationship,
  updateSpawnedRelationship,
} from "./neo4j-client.js"
import {
  ensureCollection,
  upsertVector,
  createQdrantConfig,
} from "./qdrant-client.js"
import {
  summarizeMessages,
  generateEmbedding,
  resetClient,
} from "./summarizer.js"

function extractTextContent(message: AgentMessage): string {
  if (typeof message.content === "string") {
    return message.content
  }
  if (Array.isArray(message.content)) {
    return message.content
      .map((block) => {
        if (block.type === "text" && typeof block.text === "string") {
          return block.text
        }
        return JSON.stringify(block)
      })
      .join("\n")
  }
  return JSON.stringify(message.content)
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

function parseAgentId(sessionId: string): string {
  // Format: "agent:<agentId>:<suffix>"
  const parts = sessionId.split(":")
  if (parts.length >= 2 && parts[0] === "agent") {
    return parts[1]
  }
  return "unknown"
}

function serializeMessage(message: AgentMessage): string {
  return JSON.stringify(message)
}

function deserializeMessage(content: string): AgentMessage {
  try {
    return JSON.parse(content) as AgentMessage
  } catch {
    return { role: "user", content }
  }
}

export class NeoContextEngine {
  readonly info: ContextEngineInfo = {
    id: "neo4j-context-engine",
    name: "Neo4j Context Engine",
    version: "0.1.0",
    ownsCompaction: true,
  }

  private readonly config: EngineConfig
  private driver: Driver | null = null
  private bootstrapped = false

  constructor(config: EngineConfig) {
    this.config = config
  }

  private getDriver(): Driver {
    if (!this.driver) {
      this.driver = getDriver(
        this.config.neo4jUrl,
        this.config.neo4jUsername,
        this.config.neo4jPassword,
      )
    }
    return this.driver
  }

  private getQdrantConfig() {
    return createQdrantConfig(
      this.config.qdrantUrl,
      this.config.qdrantApiKey,
      this.config.summaryCollection,
    )
  }

  async bootstrap(params: {
    sessionId: string
    sessionFile: string
  }): Promise<BootstrapResult> {
    try {
      const d = this.getDriver()
      await createConstraintsAndIndexes(d)
      await ensureCollection(this.getQdrantConfig())

      const agentId = parseAgentId(params.sessionId)
      await ensureSessionNode(d, params.sessionId, agentId)

      this.bootstrapped = true
      return { bootstrapped: true }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[neo4j-context-engine] Bootstrap failed: ${msg}`)
      return { bootstrapped: false }
    }
  }

  async ingest(params: {
    sessionId: string
    message: AgentMessage
    isHeartbeat?: boolean
  }): Promise<IngestResult> {
    if (params.isHeartbeat) {
      return { ingested: false }
    }

    try {
      const d = this.getDriver()
      const agentId = parseAgentId(params.sessionId)
      const textContent = extractTextContent(params.message)
      const tokens = estimateTokens(textContent)
      const seq = await getNextSeq(d, params.sessionId)

      const record: MessageRecord = {
        id: randomUUID(),
        sessionId: params.sessionId,
        agentId,
        role: params.message.role,
        content: serializeMessage(params.message),
        estimatedTokens: tokens,
        createdAt: new Date().toISOString(),
        seq,
      }

      await createMessageNode(d, record)
      return { ingested: true }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[neo4j-context-engine] Ingest failed: ${msg}`)
      return { ingested: false }
    }
  }

  async ingestBatch(params: {
    sessionId: string
    messages: AgentMessage[]
    isHeartbeat?: boolean
  }): Promise<IngestBatchResult> {
    if (params.isHeartbeat) {
      return { ingested: false, count: 0 }
    }

    let ingestedCount = 0
    for (const message of params.messages) {
      const result = await this.ingest({
        sessionId: params.sessionId,
        message,
      })
      if (result.ingested) ingestedCount++
    }

    return { ingestedCount }
  }

  async afterTurn(params: {
    sessionId: string
    sessionFile: string
    messages: AgentMessage[]
    prePromptMessageCount: number
    autoCompactionSummary?: string
    isHeartbeat?: boolean
    tokenBudget?: number
    legacyCompactionParams?: Record<string, unknown>
  }): Promise<void> {
    if (params.isHeartbeat || !params.tokenBudget) return

    try {
      const d = this.getDriver()
      const totalTokens = await getSessionTokenEstimate(d, params.sessionId)

      if (totalTokens > params.tokenBudget * this.config.contextThreshold) {
        await this.compact({
          sessionId: params.sessionId,
          sessionFile: params.sessionFile,
          tokenBudget: params.tokenBudget,
        })
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[neo4j-context-engine] afterTurn failed: ${msg}`)
    }
  }

  async assemble(params: {
    sessionId: string
    messages: AgentMessage[]
    tokenBudget?: number
  }): Promise<AssembleResult> {
    try {
      const d = this.getDriver()
      const allMessages = await getSessionMessages(d, params.sessionId)

      if (allMessages.length === 0) {
        return { messages: params.messages, compactionApplied: false }
      }

      const totalTokens = allMessages.reduce((sum, m) => sum + m.estimatedTokens, 0)

      // If within budget or no budget set, return all stored messages
      if (!params.tokenBudget || totalTokens <= params.tokenBudget) {
        const deserialized = allMessages.map((m) => deserializeMessage(m.content))
        return {
          messages: deserialized,
          estimatedTokens: totalTokens,
        }
      }

      // Over budget - use summary + fresh tail
      const latestSummary = await getLatestSummary(d, params.sessionId)

      if (!latestSummary) {
        // No summary exists yet - return as many recent messages as fit
        const result = fitMessagesWithinBudget(allMessages, params.tokenBudget)
        return {
          messages: result.map((m) => deserializeMessage(m.content)),
          estimatedTokens: result.reduce((sum, m) => sum + m.estimatedTokens, 0),
        }
      }

      // Build assembled context: summary + fresh uncompacted messages
      const freshMessages = await getUnsummarizedMessages(d, params.sessionId)
      const summaryMessage: AgentMessage = {
        role: "user",
        content: `[Context Summary - covering earlier conversation]\n\n${latestSummary.content}`,
      }

      const summaryTokens = latestSummary.estimatedTokens
      const remainingBudget = params.tokenBudget - summaryTokens
      const tailMessages = fitMessagesWithinBudget(freshMessages, remainingBudget)
      const assembled = [
        summaryMessage,
        ...tailMessages.map((m) => deserializeMessage(m.content)),
      ]

      return {
        messages: assembled,
        estimatedTokens: summaryTokens + tailMessages.reduce((sum, m) => sum + m.estimatedTokens, 0),
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[neo4j-context-engine] Assemble failed: ${msg}`)
      // Fallback: return original messages
      return { messages: params.messages, compactionApplied: false }
    }
  }

  async compact(params: {
    sessionId: string
    sessionFile: string
    tokenBudget?: number
    force?: boolean
    currentTokenCount?: number
    compactionTarget?: "budget" | "threshold"
    customInstructions?: string
    legacyParams?: Record<string, unknown>
  }): Promise<CompactResult> {
    try {
      const d = this.getDriver()
      const unsummarized = await getUnsummarizedMessages(d, params.sessionId)

      // Protect fresh tail
      const freshTailCount = this.config.freshTailCount
      const compactable = unsummarized.slice(0, -freshTailCount)

      if (compactable.length < 4) {
        return {
          ok: true,
          compacted: false,
          reason: `Not enough messages to compact (${compactable.length} available, need at least 4)`,
        }
      }

      const tokensBefore = compactable.reduce((sum, m) => sum + m.estimatedTokens, 0)

      // Build conversation text for summarization
      const conversationText = compactable
        .map((m) => {
          const parsed = deserializeMessage(m.content)
          const text = extractTextContent(parsed)
          return `[${parsed.role}]: ${text}`
        })
        .join("\n\n")

      // Summarize via OpenAI
      const summaryText = await summarizeMessages(
        this.config.openaiApiKey,
        conversationText,
      )

      const tokensAfter = estimateTokens(summaryText)
      const agentId = parseAgentId(params.sessionId)
      const qdrantId = randomUUID()

      // Determine depth: if there are existing summaries, this is depth+1
      const existingSummary = await getLatestSummary(d, params.sessionId)
      const depth = existingSummary ? existingSummary.depth + 1 : 0

      const summaryRecord = {
        id: randomUUID(),
        sessionId: params.sessionId,
        agentId,
        content: summaryText,
        estimatedTokens: tokensAfter,
        messageCount: compactable.length,
        depth,
        createdAt: new Date().toISOString(),
        qdrantId,
      }

      // Create summary node and link messages
      const messageIds = compactable.map((m) => m.id)
      await createSummaryNode(d, summaryRecord, messageIds)

      // Generate embedding and upsert to Qdrant
      try {
        const embedding = await generateEmbedding(
          this.config.openaiApiKey,
          summaryText,
        )
        await upsertVector(this.getQdrantConfig(), qdrantId, embedding, {
          sessionId: params.sessionId,
          agentId,
          summaryId: summaryRecord.id,
          createdAt: summaryRecord.createdAt,
        })
      } catch (qdrantError) {
        const qdrantMsg = qdrantError instanceof Error ? qdrantError.message : String(qdrantError)
        console.error(`[neo4j-context-engine] Qdrant upsert failed (non-fatal): ${qdrantMsg}`)
        // Non-fatal: the summary is still stored in Neo4j
      }

      return {
        ok: true,
        compacted: true,
        result: {
          summary: summaryText,
          tokensBefore,
          tokensAfter,
        },
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[neo4j-context-engine] Compact failed: ${msg}`)
      return {
        ok: false,
        compacted: false,
        reason: msg,
      }
    }
  }

  async prepareSubagentSpawn(params: {
    parentSessionKey: string
    childSessionKey: string
    ttlMs?: number
  }): Promise<SubagentSpawnPreparation | undefined> {
    try {
      const d = this.getDriver()
      await createSpawnedRelationship(d, params.parentSessionKey, params.childSessionKey)

      return {
        rollback: async () => {
          await deleteSpawnedRelationship(d, params.parentSessionKey, params.childSessionKey)
        },
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[neo4j-context-engine] prepareSubagentSpawn failed: ${msg}`)
      return undefined
    }
  }

  async onSubagentEnded(params: {
    childSessionKey: string
    reason: SubagentEndReason
  }): Promise<void> {
    try {
      const d = this.getDriver()
      await updateSpawnedRelationship(d, params.childSessionKey, params.reason)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[neo4j-context-engine] onSubagentEnded failed: ${msg}`)
    }
  }

  async dispose(): Promise<void> {
    await closeDriver()
    resetClient()
    this.driver = null
    this.bootstrapped = false
  }
}

function fitMessagesWithinBudget(
  messages: MessageRecord[],
  tokenBudget: number,
): MessageRecord[] {
  // Take messages from the end (most recent) that fit within budget
  const result: MessageRecord[] = []
  let remaining = tokenBudget

  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].estimatedTokens > remaining) break
    remaining -= messages[i].estimatedTokens
    result.unshift(messages[i])
  }

  return result
}
