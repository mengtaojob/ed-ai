import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';
import { supportModel } from '../mastra/gateways/ollama.ts';
import { knowledgeCitations } from './knowledge-citations.ts';
import { supportInstructions } from './prompts/support.ts';
import { supportRouting } from './support-routing.ts';
import { businessTools } from './tools/business-tools.ts';
import { knowledgeTools } from './tools/knowledge-tool.ts';

/** 组装本地客服 Agent。LAYA 路由负责选工具，物流分支可切换到 MLX，默认使用 Ollama。 */
export const supportAgent = new Agent({
  id: 'support-agent',
  name: '本地客服 Agent',
  instructions: supportInstructions,
  model: supportModel,
  tools: { ...businessTools, ...knowledgeTools },
  inputProcessors: [supportRouting],
  outputProcessors: [knowledgeCitations],
  memory: new Memory({ options: { lastMessages: 8, generateTitle: false } }),
  defaultOptions: { maxSteps: 2, modelSettings: { temperature: 0, maxOutputTokens: 512 } },
});
