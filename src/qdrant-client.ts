interface QdrantConfig {
  readonly url: string
  readonly apiKey: string
  readonly collection: string
}

interface UpsertPayload {
  sessionId: string
  agentId: string
  summaryId: string
  createdAt: string
}

async function qdrantFetch(
  config: QdrantConfig,
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  const url = `${config.url}${path}`
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(config.apiKey ? { "api-key": config.apiKey } : {}),
    ...(options.headers as Record<string, string> ?? {}),
  }
  return fetch(url, { ...options, headers })
}

export async function ensureCollection(config: QdrantConfig): Promise<void> {
  const checkRes = await qdrantFetch(config, `/collections/${config.collection}`)

  if (checkRes.ok) return

  const createRes = await qdrantFetch(config, `/collections/${config.collection}`, {
    method: "PUT",
    body: JSON.stringify({
      vectors: {
        size: 1536,
        distance: "Cosine",
      },
    }),
  })

  if (!createRes.ok) {
    const body = await createRes.text()
    throw new Error(`Failed to create Qdrant collection "${config.collection}": ${createRes.status} ${body}`)
  }
}

export async function upsertVector(
  config: QdrantConfig,
  id: string,
  vector: number[],
  payload: UpsertPayload,
): Promise<void> {
  const res = await qdrantFetch(config, `/collections/${config.collection}/points`, {
    method: "PUT",
    body: JSON.stringify({
      points: [
        {
          id,
          vector,
          payload,
        },
      ],
    }),
  })

  if (!res.ok) {
    const body = await res.text()
    throw new Error(`Failed to upsert vector to Qdrant: ${res.status} ${body}`)
  }
}

export async function searchSimilar(
  config: QdrantConfig,
  vector: number[],
  sessionId: string,
  limit: number = 5,
): Promise<Array<{ id: string; score: number; payload: UpsertPayload }>> {
  const res = await qdrantFetch(config, `/collections/${config.collection}/points/search`, {
    method: "POST",
    body: JSON.stringify({
      vector,
      limit,
      filter: {
        must: [
          {
            key: "sessionId",
            match: { value: sessionId },
          },
        ],
      },
      with_payload: true,
    }),
  })

  if (!res.ok) {
    const body = await res.text()
    throw new Error(`Qdrant search failed: ${res.status} ${body}`)
  }

  const data = await res.json() as { result: Array<{ id: string; score: number; payload: UpsertPayload }> }
  return data.result
}

export function createQdrantConfig(url: string, apiKey: string, collection: string): QdrantConfig {
  return { url, apiKey, collection }
}
