// First-publish-only WfP dispatcher. No routes, bindings, credentials or
// deployment configuration are installed by this source module.
import { z } from 'zod';

const uuid = z.string().uuid();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const scriptTag = z.string().regex(/^[a-f0-9]{32}$/);
const slug = /^[a-z][a-z0-9-]{0,46}[a-z0-9]$/;
const suffix = '.progamestore.online';

// Conservative floor, not a substitute for current provider route inventory.
// Venue Studio and Car Studio have no existing Worker and may be eligible
// only after verified owner/creation/first-release receipts are installed.
const protectedSlugs = new Set([
  'admin',
  'api',
  'auth',
  'assets',
  'billing',
  'canvas-club',
  'cdn',
  'checkers',
  'chess',
  'console',
  'docs',
  'host',
  'influenca',
  'jade-arena',
  'kpop-world',
  'mail',
  'marketing',
  'mcp',
  'meme-garden',
  'minecrast',
  'pong',
  'pop-world',
  'roblix',
  'static',
  'status',
  'storefront',
  'support',
  'www',
]);

const receiptSchema = z.strictObject({
  profile: z.literal('wfp-first-read-only-v1'),
  state: z.literal('VERIFIED_IMMUTABLE_SCRIPT'),
  hostname: z.string(),
  gameId: z.string().regex(slug),
  creationId: uuid,
  namespaceId: uuid,
  scriptName: z.string().regex(/^pgs-[a-f0-9]{32}$/),
  scriptTag,
  sourceSha: sha,
  proofSha256: hash,
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

/** This is a private service-binding RPC, never a public request or URL.
 * The future implemented registry must only return a verified first receipt
 * after complete provider and asset-byte proof; absent/retired mapping is null.
 * The dispatcher does not trust caller-asserted identity, script, or receipt. */
interface PublishedWfpRoutes {
  resolvePublishedWfpRoute(hostname: string): Promise<unknown>;
}

export interface WfpReadOnlyDispatcherEnv {
  WFP_DISPATCHER_ENABLED?: string;
  WFP_NAMESPACE_ID?: string;
  // Optional operator-defined extra protected labels; malformed config stops.
  WFP_PROTECTED_HOSTS?: string;
  WFP_ROUTES?: PublishedWfpRoutes;
  GAMES?: Pick<DispatchNamespace, 'get'>;
}

function response(status: number, head = false): Response {
  return new Response(
    head
      ? null
      : status === 404
        ? 'Not found'
        : status === 405
          ? 'Method not allowed'
          : 'Unavailable',
    {
      status,
      headers: {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        ...(status === 405 ? { Allow: 'GET, HEAD' } : {}),
      },
    },
  );
}

function extraProtected(raw: string | undefined): Set<string> {
  if (raw === undefined) return new Set();
  if (raw.length > 16 * 1024) throw new Error('Invalid protected hosts');
  const items: unknown = JSON.parse(raw);
  if (
    !Array.isArray(items) ||
    items.length > 512 ||
    items.some((item) => typeof item !== 'string' || !slug.test(item))
  ) {
    throw new Error('Invalid protected hosts');
  }
  return new Set(items as string[]);
}

/** Route a cookie-less, read-only first-release pilot. No proxy fallback,
 * platform secrets/cookies, cross-host redirects, or public write APIs.
 * WfP selects mutable script names, so this pilot requires a sole publisher
 * and immutable-after-proof script (no later upsert/adoption). It does not
 * treat a provider tag or caller-supplied hash as native asset proof. */
export async function dispatchWfpReadOnly(
  request: Request,
  env: WfpReadOnlyDispatcherEnv,
): Promise<Response> {
  const head = request.method === 'HEAD';
  if (env.WFP_DISPATCHER_ENABLED !== 'true') return response(404, head);
  try {
    const namespace = uuid.parse(env.WFP_NAMESPACE_ID);
    const { hostname, protocol, port, pathname } = new URL(request.url);
    const id = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : '';
    const protectedExtra = extraProtected(env.WFP_PROTECTED_HOSTS);
    if (
      protocol !== 'https:' ||
      port ||
      !slug.test(id) ||
      protectedSlugs.has(id) ||
      protectedExtra.has(id)
    ) {
      return response(404, head);
    }
    // Cloudflare's URL authority is the lookup key; conflicting Host and
    // forwarded routing headers may not re-target or influence the tenant.
    const authority = request.headers.get('host');
    if (authority !== null && authority.toLowerCase() !== hostname) return response(404, head);
    if (request.method !== 'GET' && !head) return response(405);
    if (request.headers.has('upgrade') || /^\/(?:api|_pgs)(?:\/|$)/i.test(pathname))
      return response(404, head);
    // Reject ambiguous escaped slash/backslash and dot-segment paths rather
    // than relying on differences in downstream URL decoding for API gates.
    if (!/^(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(pathname)) return response(404, head);
    if (!env.WFP_ROUTES || !env.GAMES) return response(503, head);
    const raw = await env.WFP_ROUTES.resolvePublishedWfpRoute(hostname);
    if (raw === null) return response(404, head);
    const receipt = receiptSchema.parse(raw);
    if (
      receipt.hostname !== hostname ||
      receipt.gameId !== id ||
      receipt.namespaceId !== namespace ||
      receipt.scriptName !== `pgs-${receipt.creationId.replaceAll('-', '').toLowerCase()}`
    ) {
      return response(503, head);
    }
    // This first-publish pilot does not send any parent-domain session or
    // platform access token to a user Worker (including PGS auth cookies).
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) {
      if (
        [
          'cookie',
          'authorization',
          'proxy-authorization',
          'forwarded',
          'x-original-url',
          'x-rewrite-url',
          'x-http-method-override',
          'x-method-override',
          'x-http-method',
          'referer',
          'true-client-ip',
          'cf-connecting-ip',
          'cf-connecting-ipv6',
        ].includes(name.toLowerCase()) ||
        /^(?:cf-access-|x-forwarded-|x-pgs-)/i.test(name)
      )
        headers.delete(name);
    }
    const target = env.GAMES.get(
      receipt.scriptName,
      {},
      { limits: { cpuMs: 50, subRequests: 20 } },
    );
    const result = await target.fetch(new Request(request, { headers, redirect: 'manual' }));
    // Do not allow a tenant to set shared-zone cookies or clear browser state.
    // Do not follow tenant redirects in the privileged dispatch worker.
    const output = new Headers(result.headers);
    output.delete('Set-Cookie');
    output.delete('Clear-Site-Data');
    output.delete('Access-Control-Allow-Origin');
    output.delete('Access-Control-Allow-Credentials');
    output.set('Cross-Origin-Resource-Policy', 'same-origin');
    if (result.status >= 300 && result.status < 400 && result.status !== 304)
      return response(503, head);
    output.set('Cache-Control', 'no-store');
    output.set('X-Content-Type-Options', 'nosniff');
    return new Response(head ? null : result.body, { status: result.status, headers: output });
  } catch {
    // No provider paths, keys, script IDs, credentials or tenant exceptions.
    return response(503, head);
  }
}

export default { fetch: dispatchWfpReadOnly };
