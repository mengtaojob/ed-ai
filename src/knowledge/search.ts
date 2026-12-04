import { z } from 'zod';
import { embedTexts } from './embedding.ts';
import { relationSchema } from './relations.ts';
import { rerank, rerankerIdentity } from './rerank.ts';
import { articleCollection, knowledgePointId, knowledgeStore, qdrantRequest, relationCollection } from './store.ts';

import { articleSchema } from './documents.ts';
import { findGraphHits, graphHitSchema } from './graph.ts';

const hitScore = z.object({ id: z.string(), score: z.number() });
const relationHit = relationSchema.extend({ score: z.number() });
const traceSchema = z.object({
  articleHits: z.array(hitScore),
  keywordHits: z.array(hitScore).default([]),
  graphHits: z.array(graphHitSchema).default([]),
  graphStatus: z.enum(['ok', 'disabled', 'unavailable']).default('disabled'),
  relationHits: z.array(relationHit),
  hydratedArticleIds: z.array(z.string()),
  rerankInputIds: z.array(z.string()),
  ranked: z.array(hitScore),
  reranker: rerankerIdentity.nullable(),
});
export const searchResultSchema = z.object({
  status: z.enum(['ok', 'insufficient_evidence', 'unavailable']),
  evidence: z.array(articleSchema.extend({ score: z.number() })).max(3),
  trace: traceSchema.nullable(),
});
export type SearchResult = z.infer<typeof searchResultSchema>;

// 召回与重排各有一层门槛。logit 下限根据本项目中文 Demo 调试，不能当作通用置信度。
const minCosine = 0.45;
const minRerankLogit = -1.5;
const maxRerankGap = 2;

/** 按关系指向的 articleIds 批量读取 Qdrant 原文点。关系描述只能用于召回。 */
async function fetchArticles(articleIds: string[], signal?: AbortSignal) {
  if (!articleIds.length) return [];
  const ids = articleIds.map((id) => knowledgePointId(articleCollection, id));
  const points = await qdrantRequest(articleCollection, 'points', {
    ids, with_payload: true, with_vector: false,
  }, false, signal);
  const result = z.array(z.object({ id: z.string(), payload: articleSchema })).parse(points);
  const resolved = new Map(result.map(({ id, payload }) => [id, payload]));
  return articleIds.flatMap((id, index) => {
    const article = resolved.get(ids[index]);
    return article?.id === id ? [article] : [];
  });
}

function words(text: string) {
  const tokens = new Set<string>();
  for (const match of text.toUpperCase().matchAll(/[A-Z0-9][A-Z0-9-]+|\p{Script=Han}+/gu)) {
    const word = match[0];
    if (/^[A-Z0-9]/.test(word)) {
      tokens.add(word);
    } else {
      for (let i = 0; i + 1 < word.length; i++) tokens.add(word.slice(i, i + 2));
    }
  }
  return tokens;
}

/** For the small Demo corpus, use Qdrant payloads as the source for lexical retrieval. */
async function keywordSearch(query: string, signal?: AbortSignal) {
  const queryWords = words(query);
  const hits = [];
  let offset: number | string | null | undefined;
  do {
    const raw = await qdrantRequest(articleCollection, 'points/scroll', {
      limit: 100, offset, with_payload: true, with_vector: false,
    }, false, signal);
    const page = z.object({
      points: z.array(z.object({ payload: articleSchema })),
      next_page_offset: z.union([z.number(), z.string()]).nullish(),
    }).parse(raw);
    offset = page.next_page_offset;
    for (const { payload } of page.points) {
      const title = words(payload.title);
      const content = words(payload.content);
      const score = [...queryWords].reduce((total, word) => total + (title.has(word) ? 2 : 0) + (content.has(word) ? 1 : 0), 0);
      if (score >= 2) hits.push({ ...payload, score });
    }
  } while (offset != null);
  return hits.sort((a, b) => b.score - a.score).slice(0, 6);
}

/** 一次向量化后并行搜原文与关系。回查原文、按资料 ID 去重，再用问题和原文对做重排。 */
export async function searchKnowledge(query: string, signal?: AbortSignal): Promise<SearchResult> {
  const [vectors, neo4j, keywordHits] = await Promise.all([
    embedTexts([`Instruct: Given a Chinese customer support question, retrieve passages that answer the question\nQuery: ${query}`], signal),
    findGraphHits(query), keywordSearch(query, signal),
  ]);
  const [queryVector] = vectors;
  const [docs, graph] = await Promise.all([articleCollection, relationCollection].map((indexName) => (
    knowledgeStore.query({ indexName, queryVector, topK: 6 })
  )));
  signal?.throwIfAborted();
  const articleHits = docs.filter(({ score }) => score >= minCosine).map(({ metadata, score }) => ({
    ...articleSchema.parse(metadata),
    score,
  }));
  const relationHits = graph.filter(({ score }) => score >= minCosine).map(({ metadata, score }) => ({
    ...relationSchema.parse(metadata),
    score,
  }));
  const hydrated = await fetchArticles([...new Set([...relationHits, ...neo4j.graphHits].map(({ articleId }) => articleId))], signal);
  const candidates = [...new Map([
    ...articleHits.map(({ score: _score, ...article }) => [article.id, article] as const),
    ...keywordHits.map(({ score: _score, ...article }) => [article.id, article] as const),
    ...hydrated.map((article) => [article.id, article] as const),
  ]).values()];

  const trace: z.infer<typeof traceSchema> = {
    articleHits: articleHits.map(({ id, score }) => ({ id, score })),
    relationHits,
    ...neo4j,
    keywordHits: keywordHits.map(({ id, score }) => ({ id, score })),
    hydratedArticleIds: hydrated.map(({ id }) => id),
    rerankInputIds: candidates.map(({ id }) => id),
    ranked: [],
    reranker: null,
  };
  if (!candidates.length) return { status: 'insufficient_evidence', evidence: [], trace };

  const { scores, ...identity } = await rerank(query, candidates.map(({ title, content }) => `${title}\n${content}`), signal);
  const ranked = candidates.map((article, index) => ({ ...article, score: scores[index] }))
    .sort((left, right) => right.score - left.score);
  trace.reranker = identity;
  trace.ranked = ranked.map(({ id, score }) => ({ id, score }));
  // 同时按首位分数收窄证据，避免相邻主题（例如退款与保价）被一并展开。
  const cutoff = Math.max(minRerankLogit, ranked[0].score - maxRerankGap);
  const evidence = ranked.filter(({ score }) => score >= cutoff).slice(0, 3);
  return { status: evidence.length ? 'ok' : 'insufficient_evidence', evidence, trace };
}
