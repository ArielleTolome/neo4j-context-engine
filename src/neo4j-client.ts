import neo4j, { type Driver, type Session, type ManagedTransaction } from "neo4j-driver"
import type { MessageRecord, SummaryRecord } from "./types.js"

let driver: Driver | null = null

export function getDriver(url: string, username: string, password: string): Driver {
  if (!driver) {
    driver = neo4j.driver(url, neo4j.auth.basic(username, password), {
      maxConnectionPoolSize: 50,
      connectionAcquisitionTimeout: 30000,
    })
  }
  return driver
}

export async function closeDriver(): Promise<void> {
  if (driver) {
    await driver.close()
    driver = null
  }
}

function getSession(d: Driver): Session {
  return d.session({ database: "neo4j" })
}

export async function createConstraintsAndIndexes(d: Driver): Promise<void> {
  const session = getSession(d)
  try {
    const statements = [
      "CREATE CONSTRAINT message_id_unique IF NOT EXISTS FOR (m:Message) REQUIRE m.id IS UNIQUE",
      "CREATE CONSTRAINT summary_id_unique IF NOT EXISTS FOR (s:Summary) REQUIRE s.id IS UNIQUE",
      "CREATE CONSTRAINT session_id_unique IF NOT EXISTS FOR (s:Session) REQUIRE s.id IS UNIQUE",
      "CREATE INDEX message_session_seq IF NOT EXISTS FOR (m:Message) ON (m.sessionId, m.seq)",
      "CREATE INDEX summary_session IF NOT EXISTS FOR (s:Summary) ON (s.sessionId)",
      "CREATE INDEX message_session IF NOT EXISTS FOR (m:Message) ON (m.sessionId)",
    ]
    for (const stmt of statements) {
      await session.run(stmt)
    }
  } finally {
    await session.close()
  }
}

export async function ensureSessionNode(
  d: Driver,
  sessionId: string,
  agentId: string,
): Promise<void> {
  const session = getSession(d)
  try {
    await session.run(
      `MERGE (s:Session {id: $sessionId})
       ON CREATE SET s.agentId = $agentId, s.createdAt = datetime()`,
      { sessionId, agentId },
    )
  } finally {
    await session.close()
  }
}

export async function getNextSeq(d: Driver, sessionId: string): Promise<number> {
  const session = getSession(d)
  try {
    const result = await session.run(
      `MATCH (m:Message {sessionId: $sessionId})
       RETURN max(m.seq) AS maxSeq`,
      { sessionId },
    )
    const maxSeq = result.records[0]?.get("maxSeq")
    return maxSeq != null ? (neo4j.integer.toNumber(maxSeq) + 1) : 0
  } finally {
    await session.close()
  }
}

export async function createMessageNode(
  d: Driver,
  msg: MessageRecord,
): Promise<void> {
  const session = getSession(d)
  try {
    await session.executeWrite(async (tx: ManagedTransaction) => {
      await tx.run(
        `CREATE (m:Message {
          id: $id,
          sessionId: $sessionId,
          agentId: $agentId,
          role: $role,
          content: $content,
          estimatedTokens: $estimatedTokens,
          createdAt: datetime($createdAt),
          seq: $seq
        })`,
        {
          ...msg,
          estimatedTokens: neo4j.int(msg.estimatedTokens),
          seq: neo4j.int(msg.seq),
        },
      )

      // Link to Session
      await tx.run(
        `MATCH (s:Session {id: $sessionId}), (m:Message {id: $messageId})
         MERGE (s)-[:HAS_MESSAGE]->(m)`,
        { sessionId: msg.sessionId, messageId: msg.id },
      )

      // Link to previous message with NEXT relationship
      if (msg.seq > 0) {
        await tx.run(
          `MATCH (prev:Message {sessionId: $sessionId, seq: $prevSeq})
           MATCH (curr:Message {id: $messageId})
           MERGE (prev)-[:NEXT {sessionId: $sessionId}]->(curr)`,
          {
            sessionId: msg.sessionId,
            prevSeq: neo4j.int(msg.seq - 1),
            messageId: msg.id,
          },
        )
      }
    })
  } finally {
    await session.close()
  }
}

export async function getSessionMessages(
  d: Driver,
  sessionId: string,
): Promise<MessageRecord[]> {
  const session = getSession(d)
  try {
    const result = await session.run(
      `MATCH (m:Message {sessionId: $sessionId})
       RETURN m
       ORDER BY m.seq ASC`,
      { sessionId },
    )
    return result.records.map((r) => {
      const node = r.get("m").properties
      return {
        id: node.id,
        sessionId: node.sessionId,
        agentId: node.agentId,
        role: node.role,
        content: node.content,
        estimatedTokens: neo4j.integer.toNumber(node.estimatedTokens),
        createdAt: node.createdAt.toString(),
        seq: neo4j.integer.toNumber(node.seq),
      }
    })
  } finally {
    await session.close()
  }
}

export async function getUnsummarizedMessages(
  d: Driver,
  sessionId: string,
): Promise<MessageRecord[]> {
  const session = getSession(d)
  try {
    const result = await session.run(
      `MATCH (m:Message {sessionId: $sessionId})
       WHERE NOT (m)-[:SUMMARIZED_BY]->(:Summary)
       RETURN m
       ORDER BY m.seq ASC`,
      { sessionId },
    )
    return result.records.map((r) => {
      const node = r.get("m").properties
      return {
        id: node.id,
        sessionId: node.sessionId,
        agentId: node.agentId,
        role: node.role,
        content: node.content,
        estimatedTokens: neo4j.integer.toNumber(node.estimatedTokens),
        createdAt: node.createdAt.toString(),
        seq: neo4j.integer.toNumber(node.seq),
      }
    })
  } finally {
    await session.close()
  }
}

export async function createSummaryNode(
  d: Driver,
  summary: SummaryRecord,
  messageIds: string[],
): Promise<void> {
  const session = getSession(d)
  try {
    await session.executeWrite(async (tx: ManagedTransaction) => {
      // Create Summary node
      await tx.run(
        `CREATE (s:Summary {
          id: $id,
          sessionId: $sessionId,
          agentId: $agentId,
          content: $content,
          estimatedTokens: $estimatedTokens,
          messageCount: $messageCount,
          depth: $depth,
          createdAt: datetime($createdAt),
          qdrantId: $qdrantId
        })`,
        {
          ...summary,
          estimatedTokens: neo4j.int(summary.estimatedTokens),
          messageCount: neo4j.int(summary.messageCount),
          depth: neo4j.int(summary.depth),
        },
      )

      // Connect messages to summary
      await tx.run(
        `MATCH (s:Summary {id: $summaryId})
         UNWIND $messageIds AS msgId
         MATCH (m:Message {id: msgId})
         MERGE (m)-[:SUMMARIZED_BY]->(s)`,
        { summaryId: summary.id, messageIds },
      )

      // Link existing leaf summaries as children of new summary
      await tx.run(
        `MATCH (s:Summary {id: $summaryId})
         MATCH (existing:Summary {sessionId: $sessionId})
         WHERE existing.id <> $summaryId
           AND NOT (existing)-[:CHILD_OF]->(:Summary)
           AND existing.depth < s.depth
         MERGE (existing)-[:CHILD_OF]->(s)`,
        { summaryId: summary.id, sessionId: summary.sessionId },
      )
    })
  } finally {
    await session.close()
  }
}

export async function getLatestSummary(
  d: Driver,
  sessionId: string,
): Promise<SummaryRecord | null> {
  const session = getSession(d)
  try {
    const result = await session.run(
      `MATCH (s:Summary {sessionId: $sessionId})
       RETURN s
       ORDER BY s.depth DESC, s.createdAt DESC
       LIMIT 1`,
      { sessionId },
    )
    if (result.records.length === 0) return null
    const node = result.records[0].get("s").properties
    return {
      id: node.id,
      sessionId: node.sessionId,
      agentId: node.agentId,
      content: node.content,
      estimatedTokens: neo4j.integer.toNumber(node.estimatedTokens),
      messageCount: neo4j.integer.toNumber(node.messageCount),
      depth: neo4j.integer.toNumber(node.depth),
      createdAt: node.createdAt.toString(),
      qdrantId: node.qdrantId,
    }
  } finally {
    await session.close()
  }
}

export async function getSessionTokenEstimate(
  d: Driver,
  sessionId: string,
): Promise<number> {
  const session = getSession(d)
  try {
    const result = await session.run(
      `MATCH (m:Message {sessionId: $sessionId})
       RETURN sum(m.estimatedTokens) AS total`,
      { sessionId },
    )
    const total = result.records[0]?.get("total")
    return total != null ? neo4j.integer.toNumber(total) : 0
  } finally {
    await session.close()
  }
}

export async function createSpawnedRelationship(
  d: Driver,
  parentSessionId: string,
  childSessionId: string,
): Promise<void> {
  const session = getSession(d)
  try {
    await session.run(
      `MATCH (parent:Session {id: $parentId})
       MERGE (child:Session {id: $childId})
       ON CREATE SET child.createdAt = datetime()
       MERGE (parent)-[:SPAWNED {createdAt: datetime()}]->(child)`,
      { parentId: parentSessionId, childId: childSessionId },
    )
  } finally {
    await session.close()
  }
}

export async function deleteSpawnedRelationship(
  d: Driver,
  parentSessionId: string,
  childSessionId: string,
): Promise<void> {
  const session = getSession(d)
  try {
    await session.run(
      `MATCH (parent:Session {id: $parentId})-[r:SPAWNED]->(child:Session {id: $childId})
       DELETE r`,
      { parentId: parentSessionId, childId: childSessionId },
    )
  } finally {
    await session.close()
  }
}

export async function updateSpawnedRelationship(
  d: Driver,
  childSessionId: string,
  endReason: string,
): Promise<void> {
  const session = getSession(d)
  try {
    await session.run(
      `MATCH (:Session)-[r:SPAWNED]->(child:Session {id: $childId})
       SET r.endReason = $endReason, r.endedAt = datetime()`,
      { childId: childSessionId, endReason },
    )
  } finally {
    await session.close()
  }
}
