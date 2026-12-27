import { isAbsolute } from 'node:path';
import { runClaude } from './claude.js';
import { runCodex } from './codex.js';
import { identifier, type ProviderRequest, type ProviderResult } from './protocol.js';

export type { Hypothesis, ProviderRequest, ProviderResult } from './protocol.js';

export async function runProvider(request: ProviderRequest): Promise<ProviderResult> {
  if (!isAbsolute(request.cwd) || !request.prompt.trim() || Buffer.byteLength(request.prompt) > 1024 * 1024
    || (request.resumeId !== undefined && !identifier(request.resumeId))) {
    return { outcome: 'blocked', message: 'Invalid provider work request.' };
  }
  return request.provider === 'codex' ? runCodex(request) : runClaude(request);
}
