// Adapted from freegamestore-online/platform workers/mcp at 7e9e556130495e19bad34c2917dd598b7e154fc2 (MIT).
import type { AuthRequest, OAuthHelpers } from '@cloudflare/workers-oauth-provider';

interface Env {
  OAUTH_PROVIDER: OAuthHelpers;
  OAUTH_KV: KVNamespace;
  AUTH_BASE: string; // e.g. https://auth.progamestore.online
  AUTH: Fetcher; // service binding to the auth worker (verify pgs_token via /me)
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  const m = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : null;
}

/**
 * SECURITY: bind /callback to the browser that started /authorize.
 *
 * The reqId travels in the URL only, so without this cookie anyone can drive the
 * callback: an attacker registers a client, starts /authorize, takes their own
 * reqId, and gets a victim to open /callback?reqId=<theirs>. The victim's
 * pgs_token rides along on the top-level navigation, /me verifies it (it is a
 * genuine token), and completeAuthorization mints a grant for the VICTIM's
 * identity delivered to the ATTACKER's redirect_uri. PKCE does not help — the
 * attacker owns the client. @cloudflare/workers-oauth-provider does not bind
 * anything here either: it sets no cookies, and the `state` it round-trips is
 * the client's own, which the attacker chooses. Per its README the consent step
 * is the application's job, and this is that step.
 *
 * Same shape as the auth worker's fgs_oauth_state cookie (workers/auth/src/index.ts).
 * Two deliberate differences:
 *
 *  - `__Host-` prefix. FGS serves user-authored games on *.progamestore.online,
 *    so a malicious game could otherwise set a `Domain=.progamestore.online`
 *    cookie and forge this nonce from a sibling subdomain (cookie tossing).
 *    Browsers reject a `__Host-` cookie that carries a Domain attribute, which
 *    closes that. It also forces Secure + Path=/ (localhost is exempt from
 *    Secure, so `wrangler dev` is unaffected).
 *
 *  - SameSite=Lax, not Strict. The return leg reaches us via a redirect chain
 *    that passes through github.com, and Strict cookies are routinely dropped on
 *    the way back from an external IdP — Lax is what the auth worker's own state
 *    cookie uses today and is proven to survive this exact round trip. Lax costs
 *    nothing here: the guarantee is that the attacker cannot SET the victim's
 *    cookie, not that the cookie is withheld on cross-site navigation.
 */
const CSRF_COOKIE_PREFIX = '__Host-mcp_csrf_';
const SESSION_COOKIE = 'pgs_token';

/** reqId is echoed back to us in the URL and becomes part of a cookie name, so
 *  keep it to the shape we mint (a v4 UUID) rather than trusting the query. */
const REQ_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function setCsrfCookie(reqId: string, nonce: string): string {
  return `${CSRF_COOKIE_PREFIX}${reqId}=${nonce}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`;
}

function clearCsrfCookie(reqId: string): string {
  return `${CSRF_COOKIE_PREFIX}${reqId}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** The client name and the login both land inside HTML. The client name is
 *  attacker-chosen (registration is open), so escape rather than trust. */
function htmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface Stash {
  req: AuthRequest;
  nonce: string;
}

/**
 * Shared by GET and POST /callback: the reqId must be well-formed, still
 * stashed, and bound to THIS browser by the nonce cookie. With `consume` the
 * stash is deleted before anything else is checked, so whatever happens next
 * that reqId can never be used twice — the POST leg always consumes; the GET
 * leg never does, because rendering the page must not spend the request.
 */
async function loadBoundRequest(
  request: Request,
  env: Env,
  reqId: string | null,
  consume: boolean,
): Promise<Stash | Response> {
  if (!reqId || !REQ_ID_RE.test(reqId))
    return new Response('invalid or expired authorization request', { status: 400 });
  const raw = await env.OAUTH_KV.get(`mcpauthreq:${reqId}`);
  if (!raw) return new Response('invalid or expired authorization request', { status: 400 });
  if (consume) await env.OAUTH_KV.delete(`mcpauthreq:${reqId}`);

  // SECURITY: the nonce cookie proves this browser is the one that started
  // /authorize. Without it, see the CSRF_COOKIE_PREFIX note above — a victim
  // can be walked through someone else's authorization request. A stash
  // written before this check shipped has no nonce, so it fails closed and
  // the client simply reconnects.
  const stash = JSON.parse(raw) as Partial<Stash>;
  const cookieNonce = getCookie(request, `${CSRF_COOKIE_PREFIX}${reqId}`);
  if (!stash.req || !stash.nonce || !cookieNonce || cookieNonce !== stash.nonce) {
    return new Response('authorization request could not be verified — please reconnect', {
      status: 400,
    });
  }
  return stash as Stash;
}

/**
 * Ask auth whether an MCP session is valid: signed, unexpired, for MCP (never
 * a handoff or another site's session, #69), and issued after the account's
 * last deletion (#499).
 */
export function pgsMe(auth: Fetcher, token: string): Promise<Response> {
  return auth.fetch('https://auth.progamestore.online/me', {
    headers: { Cookie: `pgs_token=${token}` },
    redirect: 'error',
  });
}

/**
 * For an MCP API call: a 401 when auth no longer vouches for the FGS session
 * the grant was made from (expired, or the account was deleted, #499), so the
 * client signs in again; a 503 when auth can't answer; null to proceed.
 */
export async function refuseRevokedGrant(
  auth: Fetcher,
  props: { token?: string } | undefined,
): Promise<Response | null> {
  let status = 401;
  if (props?.token) {
    try {
      status = (await pgsMe(auth, props.token)).status;
    } catch {
      status = 503;
    }
  }
  if (status === 200) return null;
  const revoked = status === 401;
  return new Response(
    JSON.stringify({
      error: revoked ? 'invalid_token' : 'temporarily_unavailable',
      error_description: revoked
        ? 'The Pro Game Store session behind this connection is no longer valid. Reconnect to sign in again.'
        : 'Could not verify the Pro Game Store session. Try again shortly.',
    }),
    {
      status: revoked ? 401 : 503,
      headers: {
        'Content-Type': 'application/json',
        ...(revoked ? { 'WWW-Authenticate': 'Bearer error="invalid_token"' } : {}),
      },
    },
  );
}

/**
 * SECURITY: verify the token's signature via the auth worker BEFORE trusting
 * any claim from it. decodeLogin() is an unsigned read — without this, a forged
 * pgs_token cookie could set props.userId/login to any GitHub user and bypass
 * the ownership gate. Service binding avoids the same-zone loopback (CF 522).
 */
async function verifySession(
  request: Request,
  env: Env,
): Promise<{ token: string; login: string; sub: string } | Response> {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return new Response('Authentication required', { status: 401 });
  let verify: Response;
  try {
    verify = await pgsMe(env.AUTH, token);
  } catch {
    return new Response('Authentication service unavailable', { status: 503 });
  }
  if (!verify.ok)
    return new Response('Invalid or expired session', {
      status: verify.status === 401 ? 401 : 503,
    });
  const me = (await verify.json().catch(() => null)) as { id?: unknown; name?: unknown } | null;
  if (typeof me?.id !== 'string' || !me.id)
    return new Response('Invalid identity response', { status: 503 });
  return { token, sub: me.id, login: typeof me.name === 'string' ? me.name : me.id };
}

/**
 * The consent page. This is the step @cloudflare/workers-oauth-provider leaves
 * to the application: the nonce binding stops a victim being walked through an
 * attacker's request, but not a victim INDUCED to start one — click an
 * attacker's /authorize link while signed in and, without this page, the flow
 * completes silently. Naming the client and the account, and requiring a
 * click, is what turns that into an informed choice.
 *
 * The form POSTs back to /callback. The nonce cookie is SameSite=Lax, so a
 * cross-site form post cannot carry it, which is what binds the decision to
 * this browser without a second token.
 */
function consentPage(reqId: string, clientName: string, login: string): string {
  const client = htmlEscape(clientName);
  const user = htmlEscape(login);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Connect Pro Game Store MCP</title>
  <style>
    body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f19;color:#e5e7eb}
    main{max-width:440px;padding:32px;border:1px solid #1f2937;border-radius:12px;background:#111827;box-shadow:0 12px 32px rgba(0,0,0,.4)}
    h1{font-size:22px;margin:0 0 12px}
    p{line-height:1.5;margin:0 0 20px;color:#9ca3af}
    strong{color:#f9fafb}
    ul{margin:0 0 20px;padding-left:20px;color:#9ca3af;line-height:1.5}
    .actions{display:flex;gap:12px}
    button{flex:1;padding:10px 16px;border-radius:8px;font-weight:700;font-size:15px;cursor:pointer;border:1px solid transparent}
    button.allow{background:#22c55e;color:#052e16}
    button.deny{background:transparent;color:#e5e7eb;border-color:#374151}
  </style>
</head>
<body>
  <main>
    <h1>Connect Pro Game Store MCP</h1>
    <p><strong>${client}</strong> wants to use Pro Game Store MCP tools as <strong>${user}</strong>.</p>
    <p>If you allow it, this connection can read your PGS identity and whether you may create games.</p>
    <form method="POST" action="/callback">
      <input type="hidden" name="reqId" value="${htmlEscape(reqId)}">
      <div class="actions">
        <button class="deny" type="submit" name="action" value="deny">Cancel</button>
        <button class="allow" type="submit" name="action" value="allow" autofocus>Allow</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Step 1 — MCP client lands here. Stash its OAuth request, bounce to auth worker.
    if (url.pathname === '/authorize') {
      let oauthReqInfo;
      try {
        oauthReqInfo = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      } catch {
        // Unknown/stale client (e.g. registered against an older server) — fail
        // gracefully so mcp-remote re-registers instead of seeing a 500.
        return new Response('invalid_client: please reconnect to re-register', { status: 400 });
      }
      if (!oauthReqInfo.clientId) return new Response('invalid_request', { status: 400 });

      // SECURITY: PKCE (S256) is mandatory.
      //
      // @cloudflare/workers-oauth-provider only RUNS PKCE verification when a
      // code_challenge is present, so a client that omits one silently falls back
      // to registered-redirect_uri matching as the only protection on the
      // authorization code. That is an absence rather than an error, so nothing
      // upstream reports it. Reject here, before anything is stashed, so the 400
      // costs no cleanup. PAGS and PAS both hard-400 the same way.
      //
      // Note the method check covers the ABSENT case too: parseAuthRequest
      // defaults code_challenge_method to "plain" (never undefined), and plain
      // lets anyone who observes the authorization URL replay the verifier.
      // Checking `!== 'S256'` therefore rejects both `plain` and omitted.
      //
      // Done here rather than via the provider's own `allowPlainPKCE: false`
      // option: that makes parseAuthRequest THROW, and the catch above turns any
      // throw into "invalid_client: please reconnect to re-register" — a
      // misleading message for what is actually a malformed PKCE request.
      if (!oauthReqInfo.codeChallenge) {
        return new Response('code_challenge required (PKCE S256)', { status: 400 });
      }
      if (oauthReqInfo.codeChallengeMethod !== 'S256') {
        return new Response('code_challenge_method must be S256', { status: 400 });
      }

      const reqId = crypto.randomUUID();
      const nonce = crypto.randomUUID();
      await env.OAUTH_KV.put(`mcpauthreq:${reqId}`, JSON.stringify({ req: oauthReqInfo, nonce }), {
        expirationTtl: 600,
      });

      const callback = new URL('/callback', url.origin);
      callback.searchParams.set('reqId', reqId);

      const login = new URL('/login', env.AUTH_BASE);
      login.searchParams.set('redirect', callback.toString());
      // Manual Response rather than Response.redirect() — the latter returns
      // immutable headers, so Set-Cookie cannot be attached.
      return new Response(null, {
        status: 302,
        headers: { Location: login.toString(), 'Set-Cookie': setCsrfCookie(reqId, nonce) },
      });
    }

    // Step 2 — back from the auth worker with the pgs_token cookie set. Show
    // the consent page; nothing is consumed or minted on this leg.
    if (url.pathname === '/callback' && request.method === 'GET') {
      const reqId = url.searchParams.get('reqId');
      const stash = await loadBoundRequest(request, env, reqId, false);
      if (stash instanceof Response) return stash;

      const session = await verifySession(request, env);
      if (session instanceof Response) {
        if (session.status !== 401) return session;
        const login = new URL('/login', env.AUTH_BASE);
        login.searchParams.set('redirect', request.url);
        return Response.redirect(login.toString(), 302);
      }

      // The registration can vanish between /authorize and here (KV TTL, a
      // redeploy that rotated the client store). Fail closed rather than show
      // a page that names nobody — and spend the stash so it is not retried.
      const client = await env.OAUTH_PROVIDER.lookupClient(stash.req.clientId);
      if (!client) {
        await env.OAUTH_KV.delete(`mcpauthreq:${reqId}`);
        return new Response('invalid_client: please reconnect to re-register', {
          status: 400,
          headers: { 'Set-Cookie': clearCsrfCookie(reqId as string) },
        });
      }

      return new Response(
        consentPage(
          reqId as string,
          client.clientName || 'your MCP client',
          session.login ?? 'Pro Game Store user',
        ),
        {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            // The consent form grants a client access to the user's games: no
            // page may frame it (#465).
            'content-security-policy': "frame-ancestors 'none'",
            'x-frame-options': 'DENY',
          },
        },
      );
    }

    // Step 3 — the user's decision. The stash is consumed whichever way it goes.
    if (url.pathname === '/callback' && request.method === 'POST') {
      let form: FormData;
      try {
        form = await request.formData();
      } catch {
        return new Response('invalid_request', { status: 400 });
      }
      const reqId = form.get('reqId');
      const action = form.get('action');
      const stash = await loadBoundRequest(
        request,
        env,
        typeof reqId === 'string' ? reqId : null,
        true,
      );
      if (stash instanceof Response) return stash;
      const oauthReqInfo = stash.req;

      if (action === 'deny') {
        // OAuth 2.1 §4.1.2.1: the client learns the user said no via its own
        // redirect_uri. parseAuthRequest already matched that URI against the
        // registration, so this is not an open redirect. No grant exists.
        const back = new URL(oauthReqInfo.redirectUri);
        back.searchParams.set('error', 'access_denied');
        if (oauthReqInfo.state) back.searchParams.set('state', oauthReqInfo.state);
        return new Response(null, {
          status: 302,
          headers: { Location: back.toString(), 'Set-Cookie': clearCsrfCookie(reqId as string) },
        });
      }
      if (action !== 'allow') return new Response('invalid_request', { status: 400 });

      // Re-verify on the decision leg: the GET's check proves nothing about
      // this request, and the session may have expired in between.
      const session = await verifySession(request, env);
      if (session instanceof Response) return session;
      const { token: pgsToken, login, sub } = session;

      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: oauthReqInfo,
        // SECURITY/CORRECTNESS: the library packs tokens as
        // `userId:grantId:secret` and unwrapToken() rejects anything that does
        // not split into exactly 3 parts — so a colon here makes EVERY token
        // minted for this grant unparseable, not merely malformed. Every MCP
        // call then 401s with nothing pointing at the cause.
        //
        // decodeLogin() falls back to the JWT `sub`, and GitHub's sub is
        // `github:<id>`. Currently shadowed (the GitHub mint always sets a
        // `login` claim, and Google's sub is numeric), so this is latent rather
        // than live — but the fallback is deliberately retained and pinned by
        // test, so sanitize defensively as PAGS does.
        //
        // Only the library-facing userId is sanitized. `metadata.label` is
        // display text and `props.userId` is what the tools' ownership gate
        // compares against the registry's creatorGithub — rewriting either
        // would be a behaviour change.
        userId: sub.replace(/:/g, '_'),
        scope: oauthReqInfo.scope ?? [],
        metadata: { label: login ?? 'Pro Game Store user' },
        // props reach the MCP tools as this.props
        props: { token: pgsToken, userId: sub, sub },
      });
      // The nonce has done its job — expire it rather than leaving one dead
      // cookie per authorization behind in the browser.
      return new Response(null, {
        status: 302,
        headers: { Location: redirectTo, 'Set-Cookie': clearCsrfCookie(reqId as string) },
      });
    }

    if (url.pathname === '/' || url.pathname === '') {
      // A client pointed at the origin instead of /mcp sends either
      // `GET / Accept: text/event-stream` (SSE transport) or a JSON-RPC POST.
      // Answering 200 with a non-stream body reads as "stream opened, then
      // dropped" and the client redials ~1/sec forever. 405 is the "wrong
      // number" that stops the redial. OPTIONS/HEAD fall through so CORS
      // preflight is unaffected.
      const wantsStream = (request.headers.get('accept') ?? '').includes('text/event-stream');
      if (wantsStream || request.method === 'POST') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32000,
              message:
                'Method Not Allowed - the MCP endpoint is https://mcp.progamestore.online/mcp',
            },
          }),
          { status: 405, headers: { 'content-type': 'application/json', allow: 'GET, HEAD' } },
        );
      }
      return new Response(
        'Pro Game Store MCP\nConnect: npx mcp-remote https://mcp.progamestore.online/mcp\nSign-in is delegated to auth.progamestore.online.\n',
        { headers: { 'content-type': 'text/plain' } },
      );
    }

    return new Response('Not found', { status: 404 });
  },
};
