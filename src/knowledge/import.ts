import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { deleteDocument, documentSchema, importDocument, seedDocuments } from './documents.ts';
import { closeGraph } from './graph.ts';

const [command, argument] = process.argv.slice(2);
try {
  if (command === '--delete' && argument) {
    await deleteDocument(argument);
    console.log('已删除', argument);
  } else if (!command || (command === '--file' && argument)) {
    const input: unknown = command ? JSON.parse(await readFile(argument, 'utf8')) : seedDocuments;
    const documents = z.array(documentSchema).parse(Array.isArray(input) ? input : [input]);
    if (new Set(documents.map(({ id }) => id)).size !== documents.length) throw new Error('资料 ID 重复');
    for (const document of documents) console.log('已导入', await importDocument(document));
  } else {
    throw new Error('用法：npm run knowledge:import -- [--file path.json | --delete ARTICLE-ID]');
  }
} finally {
  await closeGraph();
}
