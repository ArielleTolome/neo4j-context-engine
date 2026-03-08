import { NeoContextEngine } from "./src/engine.js"

interface OpenClawPluginApi {
  config: Record<string, unknown>
  registerContextEngine(engine: unknown): void
}

export default function plugin(api: OpenClawPluginApi) {
  const config = api.config

  const neo4jUrl = (config.neo4jUrl as string) || process.env.NEO4J_URL
  const neo4jUsername = (config.neo4jUsername as string) || process.env.NEO4J_USERNAME || "neo4j"
  const neo4jPassword = (config.neo4jPassword as string) || process.env.NEO4J_PASSWORD
  const qdrantUrl = (config.qdrantUrl as string) || process.env.QDRANT_URL
  const qdrantApiKey = (config.qdrantApiKey as string) || process.env.QDRANT_API_KEY || ""
  const openaiApiKey = (config.openaiApiKey as string) || process.env.OPENAI_API_KEY

  if (!neo4jUrl) throw new Error("[neo4j-context-engine] neo4jUrl is required (config or NEO4J_URL env)")
  if (!neo4jPassword) throw new Error("[neo4j-context-engine] neo4jPassword is required (config or NEO4J_PASSWORD env)")
  if (!qdrantUrl) throw new Error("[neo4j-context-engine] qdrantUrl is required (config or QDRANT_URL env)")
  if (!openaiApiKey) throw new Error("[neo4j-context-engine] openaiApiKey is required (config or OPENAI_API_KEY env)")

  const engine = new NeoContextEngine({
    neo4jUrl,
    neo4jUsername,
    neo4jPassword,
    qdrantUrl,
    qdrantApiKey,
    openaiApiKey,
    contextThreshold: (config.contextThreshold as number) ?? 0.75,
    freshTailCount: (config.freshTailCount as number) ?? 6,
    summaryCollection: (config.summaryCollection as string) ?? "context-summaries",
  })

  api.registerContextEngine(engine)
}
