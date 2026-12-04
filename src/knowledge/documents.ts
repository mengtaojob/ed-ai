import { z } from 'zod';
import { knowledgeArticles } from '../business/knowledge/index.ts';
import { replaceGraphRelations } from './graph.ts';
import { knowledgeRelations, relationSchema } from './relations.ts';
import { articleCollection, qdrantRequest, relationCollection, upsertKnowledge } from './store.ts';

export const articleIdSchema = z.string().regex(/^[A-Z][A-Z0-9-]{1,79}$/);
export const articleSchema = z.object({
  id: articleIdSchema,
  title: z.string().trim().min(1).max(100),
  content: z.string().trim().min(1).max(1500),
  source: z.string().trim().min(1).max(200),
});
export const documentSchema = articleSchema.extend({
  relations: z.array(relationSchema.omit({ articleId: true })).max(20).default([]),
}).refine(({ relations }) => new Set(relations.map(({ id }) => id)).size === relations.length, '关系 ID 重复');

export const seedDocuments = knowledgeArticles.map((article) => ({
  ...article, relations: knowledgeRelations.filter(({ articleId }) => articleId === article.id),
}));

const matchArticleId = (id: string) => ({ must: [{ key: 'articleId', match: { value: id } }] });

/** 以原文 ID 更新资料，再重建该资料的关系索引。两个存储之间通过同 ID 重试收敛。 */
export async function importDocument(raw: unknown) {
  const { relations, ...article } = documentSchema.parse(raw);
  const entries = relations.map((relation) => ({ ...relation, articleId: article.id }));
  await upsertKnowledge(articleCollection, [{
    id: article.id, text: `${article.title}\n${article.content}`, payload: article,
  }]);
  // 关系向量的点 ID 按原文分组，允许独立资料使用相同的关系 ID。
  await qdrantRequest(relationCollection, 'points/delete?wait=true', { filter: matchArticleId(article.id) }, true);
  if (entries.length) {
    await upsertKnowledge(relationCollection, entries.map((relation) => ({
      id: `${article.id}:${relation.id}`,
      text: `${relation.subject} ${relation.predicate} ${relation.object}`, payload: relation,
    })));
  }
  await replaceGraphRelations(article.id, entries);
  return article.id;
}

/** 优先移除 Qdrant 原文，使清理过程中残留的关系也无法回查到可引用证据。 */
export async function deleteDocument(id: string) {
  id = articleIdSchema.parse(id);
  await qdrantRequest(articleCollection, 'points/delete?wait=true', {
    filter: { must: [{ key: 'id', match: { value: id } }] },
  }, true);
  await qdrantRequest(relationCollection, 'points/delete?wait=true', { filter: matchArticleId(id) }, true);
  await replaceGraphRelations(id, []);
}
