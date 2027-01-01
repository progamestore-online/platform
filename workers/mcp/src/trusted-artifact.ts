/** Authenticated artifact provenance checks. This module does not deploy or execute artifacts. */
export interface ArtifactPolicy {
  repo: string;
  repoId: number;
  workflowPath: string;
  /** Exact audited GitHub artifact blob hosts, from operator registration only. */
  artifactRedirectHosts?: string[];
  /** Operator opt-in for the rotating, narrowly named GitHub Actions results pool. */
  allowGitHubArtifactStoragePool?: boolean;
}

export interface ArtifactRequest {
  runId: number;
  sha: string;
  artifactName: string;
  artifactId?: number;
  expectedDigest?: string;
  maxBytes?: number;
}

export type ArtifactResult =
  | { ok: true; bytes: Uint8Array; digest: string; artifactId: number; runId: number; sha: string }
  | { ok: false; reason: string };

/** GitHub Actions uses numbered production result storage accounts. This
 * pattern only validates a candidate; it does not authorize any host globally. */
export const artifactBlobHostPattern = /^productionresultssa[0-9]{1,3}\.blob\.core\.windows\.net$/;
const maxBytes = 20 * 1024 * 1024;
const failure = (): ArtifactResult => ({ ok: false, reason: 'Artifact validation failed' });

/** Extract a bounded, single-disk ZIP without executing its contents. */
export async function extractArtifact(
  zipBuffer: ArrayBuffer,
  _policy: ArtifactPolicy,
  expandedLimit = 50 * 1024 * 1024,
): Promise<Map<string, Uint8Array>> {
  return extractArchive(zipBuffer, expandedLimit, (name) =>
    /\.(js|mjs|cjs|ts|json|html|css|wasm|txt|map|svg|webp|png|jpe?g|gif|ico|avif|woff2?|ttf|otf|glb|webmanifest)$/i.test(
      name,
    ),
  );
}

/** Dormant multipart pipeline only. The small live path above retains its
 * original allowlist and limits; each new shard is independently bounded. */
export async function extractMultipartShard(
  zipBuffer: ArrayBuffer,
): Promise<Map<string, Uint8Array>> {
  if (zipBuffer.byteLength > 4 * 1024 * 1024) throw new Error('Invalid artifact archive');
  return extractArchive(
    zipBuffer,
    12 * 1024 * 1024,
    (name) =>
      /^(modules|assets)\/[A-Za-z0-9_./-]{1,240}$/.test(name) &&
      (/\.(js|mjs|json|html|css|wasm|txt|map|svg|webp|png|jpe?g|gif|ico|avif|woff2?|ttf|otf|glb|webmanifest)$/i.test(
        name,
      ) ||
        (name.startsWith('assets/') && /\.(mp3|bin)$/i.test(name))),
  );
}

async function extractArchive(
  zipBuffer: ArrayBuffer,
  expandedLimit: number,
  allowedName: (name: string) => boolean,
): Promise<Map<string, Uint8Array>> {
  const bytes = new Uint8Array(zipBuffer);
  const view = new DataView(zipBuffer);
  const bad = (): never => {
    throw new Error('Invalid artifact archive');
  };
  if (bytes.length < 22 || bytes.length > maxBytes) return bad();
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (
      view.getUint32(i, true) === 0x06054b50 &&
      i + 22 + view.getUint16(i + 20, true) === bytes.length
    ) {
      end = i;
      break;
    }
  }
  if (end < 0 || view.getUint16(end + 4, true) || view.getUint16(end + 6, true)) return bad();
  const count = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  let pos = view.getUint32(end + 16, true);
  if (count > 500 || count !== view.getUint16(end + 8, true) || pos + size !== end) return bad();
  const result = new Map<string, Uint8Array>();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || view.getUint32(pos, true) !== 0x02014b50) return bad();
    const flags = view.getUint16(pos + 8, true),
      method = view.getUint16(pos + 10, true);
    const compressed = view.getUint32(pos + 20, true),
      uncompressed = view.getUint32(pos + 24, true);
    const nameSize = view.getUint16(pos + 28, true),
      extra = view.getUint16(pos + 30, true),
      comment = view.getUint16(pos + 32, true);
    const local = view.getUint32(pos + 42, true);
    if (
      pos + 46 + nameSize + extra + comment > end ||
      flags & 1 ||
      ![0, 8].includes(method) ||
      uncompressed > 5 * 1024 * 1024
    )
      return bad();
    total += uncompressed;
    if (total > Math.min(expandedLimit, 50 * 1024 * 1024)) return bad();
    const name = new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.subarray(pos + 46, pos + 46 + nameSize),
    );
    if (
      !name ||
      name.startsWith('/') ||
      name.includes('\\') ||
      name.split('/').some((part) => !part || part === '.' || part === '..') ||
      !allowedName(name) ||
      result.has(name)
    )
      return bad();
    if (
      local + 30 > end ||
      view.getUint32(local, true) !== 0x04034b50 ||
      view.getUint16(local + 6, true) !== flags ||
      view.getUint16(local + 8, true) !== method
    )
      return bad();
    const localNameSize = view.getUint16(local + 26, true),
      localExtra = view.getUint16(local + 28, true);
    const start = local + 30 + localNameSize + localExtra;
    if (
      start + compressed > view.getUint32(end + 16, true) ||
      new TextDecoder('utf-8', { fatal: true }).decode(
        bytes.subarray(local + 30, local + 30 + localNameSize),
      ) !== name
    )
      return bad();
    let data: Uint8Array;
    if (method === 0) data = bytes.slice(start, start + compressed);
    else {
      const stream = new Blob([bytes.slice(start, start + compressed)])
        .stream()
        .pipeThrough(new DecompressionStream('deflate-raw'));
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.byteLength;
        if (length > uncompressed) {
          await reader.cancel();
          return bad();
        }
        chunks.push(part.value);
      }
      data = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.length;
      }
    }
    if (data.length !== uncompressed) return bad();
    result.set(name, data);
    pos += 46 + nameSize + extra + comment;
  }
  if (pos !== end) return bad();
  return result;
}

/** The policy must come from trusted platform configuration, never from a release request. */
export async function fetchTrustedArtifact(
  policy: ArtifactPolicy,
  request: ArtifactRequest,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<ArtifactResult> {
  try {
    const redirectHosts = policy.artifactRedirectHosts ?? [];
    const allowPool = policy.allowGitHubArtifactStoragePool === true;
    if (
      (policy.allowGitHubArtifactStoragePool !== undefined &&
        typeof policy.allowGitHubArtifactStoragePool !== 'boolean') ||
      (allowPool &&
        (!Number.isSafeInteger(request.artifactId) ||
          (request.artifactId ?? 0) <= 0 ||
          typeof request.expectedDigest !== 'string' ||
          !/^sha256:[a-f0-9]{64}$/.test(request.expectedDigest))) ||
      (request.maxBytes !== undefined &&
        (!Number.isSafeInteger(request.maxBytes) || request.maxBytes <= 0)) ||
      !Array.isArray(redirectHosts) ||
      redirectHosts.length > 8 ||
      new Set(redirectHosts).size !== redirectHosts.length ||
      redirectHosts.some(
        (host) =>
          typeof host !== 'string' || host.length > 100 || !artifactBlobHostPattern.test(host),
      ) ||
      !/^progamestore-online\/[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(policy.repo) ||
      !Number.isSafeInteger(policy.repoId) ||
      policy.repoId <= 0 ||
      !/^\.github\/workflows\/[a-zA-Z0-9_-]+\.ya?ml$/.test(policy.workflowPath) ||
      !Number.isSafeInteger(request.runId) ||
      request.runId <= 0 ||
      !/^[a-f0-9]{40}$/.test(request.sha) ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(request.artifactName) ||
      !token
    )
      return failure();
    const byteLimit = Math.min(request.maxBytes ?? maxBytes, maxBytes);
    const base = `https://api.github.com/repos/${policy.repo}`;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'progamestore-mcp',
    };
    const getJson = async (path: string): Promise<unknown> => {
      const response = await fetcher(`${base}${path}`, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error('GitHub request failed');
      return response.json();
    };
    const repo = (await getJson('')) as {
      id?: unknown;
      full_name?: unknown;
      default_branch?: unknown;
    };
    if (
      repo.id !== policy.repoId ||
      repo.full_name !== policy.repo ||
      repo.default_branch !== 'main'
    )
      return failure();
    const head = (await getJson('/commits/main')) as { sha?: unknown };
    const run = (await getJson(`/actions/runs/${request.runId}`)) as {
      id?: unknown;
      path?: unknown;
      event?: unknown;
      status?: unknown;
      conclusion?: unknown;
      head_sha?: unknown;
      head_branch?: unknown;
      repository?: { id?: unknown };
      head_repository?: { id?: unknown };
    };
    if (
      head.sha !== request.sha ||
      run.id !== request.runId ||
      run.path !== policy.workflowPath ||
      run.event !== 'push' ||
      run.status !== 'completed' ||
      run.conclusion !== 'success' ||
      run.head_sha !== request.sha ||
      run.head_branch !== 'main' ||
      run.repository?.id !== policy.repoId ||
      run.head_repository?.id !== policy.repoId
    )
      return failure();
    const list = (await getJson(`/actions/runs/${request.runId}/artifacts?per_page=100`)) as {
      total_count?: unknown;
      artifacts?: Array<{
        id?: unknown;
        name?: unknown;
        expired?: unknown;
        size_in_bytes?: unknown;
        digest?: unknown;
        workflow_run?: {
          id?: unknown;
          repository_id?: unknown;
          head_repository_id?: unknown;
          head_branch?: unknown;
          head_sha?: unknown;
        };
      }>;
    };
    if (
      !Array.isArray(list.artifacts) ||
      typeof list.total_count !== 'number' ||
      list.total_count !== list.artifacts.length ||
      list.artifacts.length > 100
    )
      return failure();
    const matches = list.artifacts.filter((item) => item.name === request.artifactName);
    if (matches.length !== 1) return failure();
    const artifact = matches[0];
    if (
      !Number.isSafeInteger(artifact.id) ||
      (artifact.id as number) <= 0 ||
      artifact.expired !== false ||
      typeof artifact.size_in_bytes !== 'number' ||
      artifact.size_in_bytes <= 0 ||
      artifact.size_in_bytes > byteLimit ||
      (request.artifactId !== undefined && artifact.id !== request.artifactId) ||
      (request.expectedDigest !== undefined && artifact.digest !== request.expectedDigest) ||
      typeof artifact.digest !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(artifact.digest) ||
      (allowPool &&
        (artifact.workflow_run?.id !== request.runId ||
          artifact.workflow_run?.repository_id !== policy.repoId ||
          artifact.workflow_run?.head_repository_id !== policy.repoId ||
          artifact.workflow_run?.head_branch !== 'main' ||
          artifact.workflow_run?.head_sha !== request.sha))
    )
      return failure();
    const redirect = await fetcher(`${base}/actions/artifacts/${artifact.id}/zip`, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    if (redirect.status !== 302) return failure();
    const location = redirect.headers.get('location');
    if (!location) return failure();
    const url = new URL(location);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !(
        url.hostname === 'objects.githubusercontent.com' ||
        url.hostname.endsWith('.actions.githubusercontent.com') ||
        redirectHosts.includes(url.hostname) ||
        (allowPool && artifactBlobHostPattern.test(url.hostname))
      )
    )
      return failure();
    const response = await fetcher(url.toString(), {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok || !response.body) return failure();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > byteLimit) {
        await reader.cancel();
        return failure();
      }
      chunks.push(part.value);
    }
    if (size !== artifact.size_in_bytes) return failure();
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const digest = `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    if (digest !== artifact.digest) return failure();
    return {
      ok: true,
      bytes,
      digest,
      artifactId: artifact.id as number,
      runId: request.runId,
      sha: request.sha,
    };
  } catch {
    return failure();
  }
}
