import type { OpenAICompatibleConfig } from '@mastra/core/llm';

const endpoint = process.env.MLX_LOGISTICS_BASE_URL;

// MLX-LM 的 default_model 同时绑定启动时指定的底座和适配器。未配置端点时沿用 Ollama。
export const mlxLogisticsModel: OpenAICompatibleConfig | undefined = endpoint
  ? { providerId: 'mlx-logistics', modelId: 'default_model', url: endpoint, apiKey: 'local', api: 'chat' }
  : undefined;
