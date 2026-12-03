import axios from 'axios'
import { premiumKeysFromEnv } from './ai-providers.js'
import type { ModelReply, ModelRequest } from './agent-loop.js'

// STATUS REQ-048: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/agent-run-req048.test.ts) | E2E BELUM
/**
 * Adaptor model loop agen REQ-048: claude-sonnet-5-5 (keputusan Hans 3 Des) lewat endpoint Anthropic kompatibel OpenAI
 * yang sudah dipakai backend (`ai-providers.ts`). Pemakaian token dibaca dari `usage.prompt_tokens` dan
 * `usage.completion_tokens` jawaban; bila tidak ada, loop memperkirakan dan menandai `estimated_calls`.
 */

export const AGENT_MODEL = 'claude-sonnet-5-5'
export const AGENT_MODEL_URL = 'https://api.anthropic.com/v1/chat/completions'
export const AGENT_MODEL_TIMEOUT_MS = 60_000

export class AgentModelError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface AgentModelPost {
  (url: string, body: unknown, config: { headers: Record<string, string>; timeout: number }): Promise<{ status: number; data: any }>
}

const defaultPost: AgentModelPost = (url, body, config) => axios.post(url, body, { ...config, validateStatus: () => true })

/** Petakan `usage` gaya OpenAI ke angka loop. Nilai yang bukan bilangan bulat tak negatif dianggap tidak ada. */
export function usageFrom(data: any): { inputTokens: number; outputTokens: number } | undefined {
  const u = data?.usage
  const inp = Number(u?.prompt_tokens ?? u?.input_tokens)
  const out = Number(u?.completion_tokens ?? u?.output_tokens)
  if (!Number.isInteger(inp) || !Number.isInteger(out) || inp < 0 || out < 0) return undefined
  return { inputTokens: inp, outputTokens: out }
}

export function createAgentModel(opts: { apiKey?: string; post?: AgentModelPost; env?: Record<string, string | undefined> } = {}) {
  const post = opts.post ?? defaultPost
  return async function model(req: ModelRequest): Promise<ModelReply> {
    const apiKey = opts.apiKey ?? premiumKeysFromEnv(opts.env ?? process.env).anthropic
    if (!apiKey) throw new AgentModelError('model_unconfigured', 'Kunci model agen belum dipasang.')
    const body = {
      model: AGENT_MODEL,
      messages: [{ role: 'system', content: req.system }, ...req.messages],
      // Model Claude menghitung penalaran tersembunyi ke dalam max_tokens; batas kecil membuat jawaban kosong.
      max_tokens: Math.max(req.maxTokens, 1600),
    }
    const res = await post(AGENT_MODEL_URL, body, {
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      timeout: AGENT_MODEL_TIMEOUT_MS,
    })
    if (res.status < 200 || res.status >= 300) throw new AgentModelError('model_http', `Model agen membalas status ${res.status}.`)
    const text = res.data?.choices?.[0]?.message?.content
    const usage = usageFrom(res.data)
    return { text: typeof text === 'string' ? text : '', ...(usage ? { usage } : {}) }
  }
}
