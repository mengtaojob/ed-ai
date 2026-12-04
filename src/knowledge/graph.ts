import neo4j from 'neo4j-driver';
import { z } from 'zod';
import { relationSchema } from './relations.ts';

const url = process.env.NEO4J_URL;
const driver = url ? neo4j.driver(url, undefined, { connectionAcquisitionTimeout: 4_000 }) : undefined;
const database = process.env.NEO4J_DATABASE || 'neo4j';
let constraints: Promise<unknown> | undefined;

// 同一进程中的导入共用约束初始化操作。初始化失败后，下一次导入可以重试。
function ensureConstraints() {
  if (!driver) return;
  constraints ??= (async () => {
    await driver.executeQuery('CREATE CONSTRAINT kb_entity_name IF NOT EXISTS FOR (n:KBEntity) REQUIRE n.name IS UNIQUE', {}, { database });
    await driver.executeQuery('CREATE CONSTRAINT kb_article_id IF NOT EXISTS FOR (n:KBArticle) REQUIRE n.id IS UNIQUE', {}, { database });
  })().catch((error: unknown) => {
    constraints = undefined;
    throw error;
  });
  return constraints;
}
export const graphHitSchema = relationSchema.extend({ path: z.array(z.string()) });
type Relation = z.infer<typeof relationSchema>;

export const normalizeTerms = (text: string) => text.toUpperCase().replace(/[\s\-]+/g, '');

/** 在一个 Neo4j 事务中替换某篇原文的关联边。传入空数组表示删除该篇原文的图索引。 */
export async function replaceGraphRelations(articleId: string, relations: readonly Relation[]) {
  if (!driver) return;
  await ensureConstraints();
  const session = driver.session({ database });
  try {
    await session.executeWrite(async (tx) => {
      await tx.run(`MATCH ()-[r:KB_RELATION {articleId: $articleId}]->() DELETE r`, { articleId });
      await tx.run(`MATCH (a:KBArticle {id: $articleId}) DETACH DELETE a`, { articleId });
      await tx.run(`
        UNWIND $relations AS item
        MERGE (a:KBEntity {name: item.subject})
        MERGE (b:KBEntity {name: item.object})
        MERGE (source:KBArticle {id: item.articleId})
        MERGE (a)-[r:KB_RELATION {id: item.id, articleId: item.articleId}]->(b)
        SET r.predicate = item.predicate, r.terms = item.terms
        MERGE (b)-[:KB_SUPPORTED_BY {relationId: item.id}]->(source)
      `, { relations: relations.map((item) => ({ ...item, terms: item.terms.map(normalizeTerms) })) });
    }, { timeout: 5_000 });
  } finally {
    await session.close();
  }
}

/** 返回实际命中的图路径和原文 ID。图服务不可用时保留状态供调试，调用方可继续使用 Qdrant。 */
export async function findGraphHits(query: string) {
  if (!driver) return { graphStatus: 'disabled' as const, graphHits: [] };
  const session = driver.session({ database, defaultAccessMode: neo4j.session.READ });
  try {
    const result = await session.executeRead((tx) => tx.run(`
      MATCH (a:KBEntity)-[r:KB_RELATION]->(b:KBEntity)-[src:KB_SUPPORTED_BY]->(doc:KBArticle)
      WHERE src.relationId = r.id AND doc.id = r.articleId
        AND any(term IN r.terms WHERE $query CONTAINS term)
      RETURN r.id AS id, doc.id AS articleId, a.name AS subject, r.predicate AS predicate,
             b.name AS object, r.terms AS terms, [a.name, r.predicate, b.name, doc.id] AS path
      ORDER BY r.id LIMIT 12
    `, { query: normalizeTerms(query) }), { timeout: 4_000 });
    return { graphStatus: 'ok' as const, graphHits: result.records.map((record) => graphHitSchema.parse(record.toObject())) };
  } catch (error) {
    console.warn('[Neo4j] 图查询不可用', error);
    return { graphStatus: 'unavailable' as const, graphHits: [] };
  } finally {
    await session.close();
  }
}

export async function closeGraph() {
  await driver?.close();
}
