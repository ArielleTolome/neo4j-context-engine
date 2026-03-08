import OpenAI from "openai"

let client: OpenAI | null = null

function getClient(apiKey: string): OpenAI {
  if (!client) {
    client = new OpenAI({ apiKey })
  }
  return client
}

export async function summarizeMessages(
  apiKey: string,
  messagesText: string,
): Promise<string> {
  const openai = getClient(apiKey)

  const response = await openai.chat.completions.create({
    model: "gpt-4.1-mini",
    messages: [
      {
        role: "system",
        content:
          "You are summarizing a conversation for an AI assistant named Christina working for Ariel Tolome. " +
          "Preserve all key facts, decisions, technical details, and context. Be thorough but concise.",
      },
      {
        role: "user",
        content: `Summarize these conversation messages:\n\n${messagesText}`,
      },
    ],
    temperature: 0.3,
    max_tokens: 2048,
  })

  const content = response.choices[0]?.message?.content
  if (!content) {
    throw new Error("OpenAI returned empty summary")
  }
  return content
}

export async function generateEmbedding(
  apiKey: string,
  text: string,
): Promise<number[]> {
  const openai = getClient(apiKey)

  const response = await openai.embeddings.create({
    model: "text-embedding-3-small",
    input: text,
  })

  const embedding = response.data[0]?.embedding
  if (!embedding) {
    throw new Error("OpenAI returned empty embedding")
  }
  return embedding
}

export function resetClient(): void {
  client = null
}
