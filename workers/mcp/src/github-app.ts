/** PGS-owned GitHub App installation token issuer. No token is returned to an MCP caller. */
const ORGANIZATION = 'progamestore-online';
const API = 'https://api.github.com';

export interface GitHubCredentialEnv {
  GITHUB_TOKEN?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
}
type Fetcher = typeof fetch;
type Cached = { token: string; expires: number };
export type GameTokenScope = 'read' | 'write' | 'scaffold';
const cache = new WeakMap<object, Map<string, Promise<Cached>>>();
const encoder = new TextEncoder();

function encode(value: Uint8Array): string {
  let binary = '';
  for (const b of value) binary += String.fromCharCode(b);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function bytes(length: number): Uint8Array {
  if (length < 128) return Uint8Array.of(length);
  const value: number[] = [];
  for (let n = length; n > 0; n >>>= 8) value.unshift(n & 255);
  return Uint8Array.of(128 | value.length, ...value);
}

function tlv(tag: number, body: Uint8Array): Uint8Array {
  return Uint8Array.of(tag, ...bytes(body.length), ...body);
}

/** GitHub-generated RSA keys may be PKCS#1; WebCrypto expects PKCS#8. */
function pkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const normalized = pem.trim().replace(/\\n/g, '\n');
  const rsa = normalized.startsWith('-----BEGIN RSA PRIVATE KEY-----');
  const match = normalized.match(
    /^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([\s\S]+)-----END \1-----$/,
  );
  if (!match) throw new Error('PGS GitHub App private key is invalid');
  const raw = Uint8Array.from(atob(match[2].replace(/\s/g, '')), (c) => c.charCodeAt(0));
  if (!rsa) return raw;
  // PKCS#8 PrivateKeyInfo, rsaEncryption algorithm identifier.
  const algorithm = Uint8Array.of(
    0x30,
    0x0d,
    0x06,
    0x09,
    0x2a,
    0x86,
    0x48,
    0x86,
    0xf7,
    0x0d,
    0x01,
    0x01,
    0x01,
    0x05,
    0x00,
  );
  return Uint8Array.from(
    tlv(0x30, Uint8Array.of(0x02, 0x01, 0x00, ...algorithm, ...tlv(0x04, raw))),
  );
}

async function jwt(id: string, pem: string, now: number): Promise<string> {
  try {
    const key = await crypto.subtle.importKey(
      'pkcs8',
      pkcs8(pem),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const seconds = Math.floor(now / 1000);
    const unsigned =
      encode(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))) +
      '.' +
      encode(encoder.encode(JSON.stringify({ iat: seconds - 30, exp: seconds + 9 * 60, iss: id })));
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned));
    return unsigned + '.' + encode(new Uint8Array(sig));
  } catch {
    throw new Error('PGS GitHub App signing unavailable');
  }
}

async function issue(
  env: GitHubCredentialEnv,
  repo: string | undefined,
  fetcher: Fetcher,
  now: number,
  scope: GameTokenScope,
): Promise<Cached> {
  const app = env.GITHUB_APP_ID!;
  const installation = env.GITHUB_APP_INSTALLATION_ID!;
  if (!/^\d{1,20}$/.test(app) || !/^\d{1,20}$/.test(installation))
    throw new Error('Invalid PGS GitHub App configuration');
  const sign = await jwt(app, env.GITHUB_APP_PRIVATE_KEY!, now);
  const headers = {
    Authorization: 'Bearer ' + sign,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'progamestore-mcp',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const check = await fetcher(API + '/app/installations/' + installation, {
    headers,
    redirect: 'error',
  });
  if (!check.ok) throw new Error('PGS GitHub App installation unavailable');
  const info = (await check.json()) as {
    id?: number;
    account?: { login?: string; type?: string };
    suspended_at?: string | null;
  };
  if (
    String(info.id) !== installation ||
    info.account?.login?.toLowerCase() !== ORGANIZATION ||
    info.account?.type !== 'Organization' ||
    info.suspended_at
  )
    throw new Error('PGS GitHub App installation not authorized for this organization');
  // A creation operation requires installation-wide repository creation authority.
  // Normal game operations receive a repository-restricted token.
  const request = repo
    ? {
        repositories: [repo],
        permissions: {
          contents: scope === 'read' ? 'read' : 'write',
          actions: 'read',
          ...(scope === 'scaffold' ? { workflows: 'write' } : {}),
          metadata: 'read',
        },
      }
    : {};
  const response = await fetcher(API + '/app/installations/' + installation + '/access_tokens', {
    method: 'POST',
    headers,
    body: JSON.stringify(request),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('PGS GitHub App token issuance unavailable');
  const data = (await response.json()) as {
    token?: string;
    expires_at?: string;
    repositories?: { full_name?: string }[];
    permissions?: Record<string, string>;
  };
  const expires = Date.parse(data.expires_at ?? '');
  if (
    !data.token ||
    !Number.isFinite(expires) ||
    expires <= now + 60_000 ||
    expires > now + 65 * 60_000
  )
    throw new Error('PGS GitHub App returned an invalid token');
  if (
    repo &&
    (!Array.isArray(data.repositories) ||
      data.repositories.length !== 1 ||
      data.repositories[0].full_name?.toLowerCase() !== ORGANIZATION + '/' + repo.toLowerCase())
  )
    throw new Error('PGS GitHub App returned incorrect repository access');
  if (repo) {
    const expected = request.permissions!;
    const actual = data.permissions;
    if (
      !actual ||
      Object.entries(expected).some(([name, access]) => actual[name] !== access) ||
      Object.keys(actual).some((name) => !(name in expected))
    ) {
      throw new Error('PGS GitHub App returned incorrect repository permissions');
    }
  }
  return { token: data.token, expires };
}

/** Prefer a complete App configuration; legacy trusted token is an explicit migration fallback only. */
export async function githubToken(
  env: GitHubCredentialEnv,
  repo?: string,
  fetcher: Fetcher = fetch,
  now = Date.now(),
  scope: GameTokenScope = 'write',
): Promise<string | undefined> {
  const configured = [
    env.GITHUB_APP_ID,
    env.GITHUB_APP_INSTALLATION_ID,
    env.GITHUB_APP_PRIVATE_KEY,
  ];
  if (configured.every((v) => !v)) return env.GITHUB_TOKEN;
  if (configured.some((v) => !v)) throw new Error('PGS GitHub App configuration is incomplete');
  if (repo && !/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/i.test(repo))
    throw new Error('Invalid game repository');
  let map = cache.get(env);
  if (!map) {
    map = new Map();
    cache.set(env, map);
  }
  const key = repo ? repo.toLowerCase() + ':' + scope : 'installation';
  const previous = map.get(key);
  if (previous) {
    const token = await previous;
    if (token.expires > now + 5 * 60_000) return token.token;
    if (map.get(key) !== previous) return githubToken(env, repo, fetcher, now, scope);
  }
  const pending = issue(env, repo, fetcher, now, scope);
  map.set(key, pending);
  try {
    return (await pending).token;
  } catch {
    if (map.get(key) === pending) map.delete(key);
    throw new Error('PGS GitHub App authentication unavailable');
  }
}
