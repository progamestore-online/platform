import { z } from 'zod';
export const designReadInput = {
  game_id: z.string(),
  category: z.string(),
  action: z.enum(['schema', 'list', 'get']),
  id: z.string().optional(),
};
export const designWriteInput = {
  game_id: z.string(),
  category: z.string(),
  id: z.string(),
  expected_revision: z.number().int().min(0).max(999999),
  asset: z.record(z.string(), z.unknown()),
  validate_only: z.boolean(),
};
export interface CreativeBinding {
  execute(owner: string, input: Record<string, unknown>): Promise<unknown>;
}
type CreativeEnv = { INFLUENCA_CREATIVE?: CreativeBinding; MCP_READ_ONLY?: string };
export async function callDesign(
  env: CreativeEnv,
  user: string,
  input: Record<string, unknown>,
  write = false,
) {
  if (!user) throw new Error('Authentication required');
  if (input.game_id !== 'influenca' || !env.INFLUENCA_CREATIVE)
    throw new Error('Game does not provide creative actions');
  if (write && input.validate_only !== true && env.MCP_READ_ONLY === '1')
    throw new Error('MCP is read-only');
  const request = write
    ? {
        action: input.validate_only === true ? 'validate' : 'save',
        category: input.category,
        id: input.id,
        expected_revision: input.expected_revision,
        asset: input.asset,
      }
    : { action: input.action, category: input.category, id: input.id };
  const result = await env.INFLUENCA_CREATIVE.execute(user, request);
  if (result && typeof result === 'object' && 'error' in result)
    throw new Error(String(result.error));
  return result;
}
