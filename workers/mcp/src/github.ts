const MAX_FILE_SIZE = 1024 * 1024;
const protectedRepos = new Set(['platform', 'marketing', 'storefront', 'admin', 'auth', 'mcp']);

export function validateRepo(repo: string): void {
  const match = /^progamestore-online\/([a-z0-9][a-z0-9-]*)$/i.exec(repo);
  const name = match?.[1].toLowerCase();
  if (!name || protectedRepos.has(name) || name === 'template' || name.startsWith('template-')) {
    throw new Error('Protected or invalid repository');
  }
}

export function validatePath(path: string): void {
  if (
    !path ||
    path.startsWith('/') ||
    path.includes('\\') ||
    [...path].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('Invalid repository path');
  }
}

async function github(
  token: string | undefined,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<unknown> {
  if (!token) throw new Error('GitHub access unavailable: GITHUB_TOKEN is not set');
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'progamestore-mcp',
    },
    redirect: 'error',
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`GitHub request failed (${response.status})`);
  return response.json();
}

export async function checkTemplateReady(
  owner: string,
  repo: string,
  token: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<{ ready: boolean; reason?: string }> {
  if (
    owner !== 'progamestore-online' ||
    !['template-realtime', 'template-turn-based', 'template-3d-persistent'].includes(repo)
  )
    return { ready: false, reason: 'Unknown source template' };
  if (!token) return { ready: false, reason: 'GitHub access unavailable for template check' };
  try {
    const response = await fetcher(`https://api.github.com/repos/${owner}/${repo}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'progamestore-mcp',
      },
      redirect: 'error',
    });
    if (!response.ok)
      return {
        ready: false,
        reason: `Unable to read GitHub template ${owner}/${repo} (HTTP ${response.status})`,
      };
    const metadata = (await response.json()) as { is_template?: unknown };
    if (metadata?.is_template !== true)
      return {
        ready: false,
        reason: `GitHub repository ${owner}/${repo} is not enabled as a template; ask an administrator to enable the Template repository setting`,
      };
    return { ready: true };
  } catch {
    return { ready: false, reason: `Unable to read GitHub template ${owner}/${repo}` };
  }
}

export async function listRepoFiles(repo: string, token?: string): Promise<string[]> {
  validateRepo(repo);
  const data = (await github(token, `repos/${repo}/git/trees/HEAD?recursive=1`)) as {
    truncated?: boolean;
    tree?: Array<{ path: string; type: string; mode: string }>;
  };
  if (data.truncated || !Array.isArray(data.tree))
    throw new Error('GitHub tree unavailable or truncated');
  return data.tree
    .filter((entry) => entry.type === 'blob' && entry.mode !== '120000')
    .map((entry) => entry.path);
}

export async function readRepoFile(
  repo: string,
  path: string,
  token?: string,
  knownFiles?: string[],
): Promise<{ encoding: 'base64' | 'utf-8'; content: string; size: number; sizeLimit: number }> {
  validateRepo(repo);
  validatePath(path);
  const files = knownFiles ?? (await listRepoFiles(repo, token));
  if (!files.includes(path)) throw new Error('File not found');
  const data = (await github(
    token,
    `repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`,
  )) as {
    type?: string;
    encoding?: string;
    content?: string;
    size?: number;
  };
  if (
    data.type !== 'file' ||
    data.encoding !== 'base64' ||
    typeof data.content !== 'string' ||
    typeof data.size !== 'number' ||
    data.size < 0 ||
    data.size > MAX_FILE_SIZE
  ) {
    throw new Error(`File unavailable or exceeds ${MAX_FILE_SIZE} bytes`);
  }
  const content = data.content.replace(/\s/g, '');
  let decoded: string;
  try {
    decoded = atob(content);
  } catch {
    throw new Error('Invalid GitHub file content');
  }
  if (decoded.length !== data.size) throw new Error('Invalid GitHub file size');
  try {
    const bytes = Uint8Array.from(decoded, (char) => char.charCodeAt(0));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.includes('\0'))
      return { encoding: 'utf-8', content: text, size: data.size, sizeLimit: MAX_FILE_SIZE };
  } catch {
    // Binary content remains base64.
  }
  return { encoding: 'base64', content, size: data.size, sizeLimit: MAX_FILE_SIZE };
}

/** Compare-and-swap a single existing text asset. The Contents API requires
 * its current blob SHA; a concurrent publisher gets a conflict, never a merge
 * that silently overwrites another creator's manifest. */
export async function readVersionedText(
  repo: string,
  path: string,
  token?: string,
): Promise<{ sha: string; content: string }> {
  validateRepo(repo);
  validatePath(path);
  if (!(await listRepoFiles(repo, token)).includes(path))
    throw new Error('Asset manifest unavailable');
  const file = (await github(
    token,
    `repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=main`,
  )) as { sha?: unknown; type?: unknown; encoding?: unknown; content?: unknown; size?: unknown };
  if (
    file.type !== 'file' ||
    file.encoding !== 'base64' ||
    typeof file.sha !== 'string' ||
    !/^[a-f0-9]{40}$/i.test(file.sha) ||
    typeof file.content !== 'string' ||
    typeof file.size !== 'number' ||
    file.size > WRITE_FILE_LIMIT
  )
    throw new Error('Invalid manifest file');
  const raw = atob(file.content.replace(/\s/g, ''));
  if (raw.length !== file.size) throw new Error('Invalid manifest size');
  return {
    sha: file.sha,
    content: new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(raw, (c) => c.charCodeAt(0)),
    ),
  };
}
export async function replaceVersionedText(
  repo: string,
  path: string,
  content: string,
  expectedSha: string,
  message: string,
  token?: string,
): Promise<string> {
  validateRepo(repo);
  validatePath(path);
  if (!/^[a-f0-9]{40}$/i.test(expectedSha)) throw new Error('Invalid expected blob SHA');
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > WRITE_FILE_LIMIT) throw new Error('Write size limit exceeded');
  let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  const result = (await github(
    token,
    `repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`,
    'PUT',
    { branch: 'main', message, content: btoa(raw), sha: expectedSha },
  )) as { commit?: { sha?: unknown } };
  if (typeof result.commit?.sha !== 'string' || !/^[a-f0-9]{40}$/i.test(result.commit.sha))
    throw new Error('Invalid commit response');
  return result.commit.sha;
}

export interface FileChange {
  path: string;
  content: string;
  encoding: 'text' | 'base64';
}
export const WRITE_FILE_LIMIT = 512 * 1024;
export const WRITE_CALL_LIMIT = 512 * 1024;

export async function commitFiles(
  repo: string,
  changes: Array<{ path: string; content?: string; sha?: string | null }>,
  token?: string,
): Promise<string> {
  validateRepo(repo);
  for (let attempt = 0; attempt < 3; attempt++) {
    const ref = (await github(token, `repos/${repo}/git/ref/heads/main`)) as {
      object: { sha: string };
    };
    const parent = ref.object.sha;
    const commit = (await github(token, `repos/${repo}/git/commits/${parent}`)) as {
      tree: { sha: string };
    };
    const existing = (await github(
      token,
      `repos/${repo}/git/trees/${commit.tree.sha}?recursive=1`,
    )) as { truncated?: boolean; tree?: Array<{ path: string; mode: string; type: string }> };
    if (existing.truncated || !Array.isArray(existing.tree))
      throw new Error('GitHub tree unavailable or truncated');
    const tree = (await github(token, `repos/${repo}/git/trees`, 'POST', {
      base_tree: commit.tree.sha,
      tree: changes.map(({ path, content, sha }) => {
        const entry = existing.tree?.find((item) => item.path === path);
        if (entry && (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)))
          throw new Error('Unsupported existing file mode');
        return {
          path,
          mode: entry?.mode ?? '100644',
          type: 'blob',
          ...(content !== undefined ? { content } : { sha }),
        };
      }),
    })) as { sha: string };
    const next = (await github(token, `repos/${repo}/git/commits`, 'POST', {
      message: 'Update game files',
      tree: tree.sha,
      parents: [parent],
    })) as { sha: string };
    try {
      await github(token, `repos/${repo}/git/refs/heads/main`, 'PATCH', {
        sha: next.sha,
        force: false,
      });
      return next.sha;
    } catch (error) {
      if (!(error instanceof Error) || !/\((409|422)\)/.test(error.message) || attempt === 2)
        throw error;
    }
  }
  throw new Error('Unable to update main');
}

export async function createBlob(repo: string, content: string, token?: string): Promise<string> {
  const blob = (await github(token, `repos/${repo}/git/blobs`, 'POST', {
    content,
    encoding: 'base64',
  })) as { sha: string };
  return blob.sha;
}

export interface GithubRepository {
  id: number;
  fullName: string;
  description: string | null;
}

/** Read repository identity; a 404 is not treated as proof of absence. */
export async function readGithubRepository(
  repo: string,
  token?: string,
): Promise<GithubRepository> {
  validateRepo(repo);
  const data = (await github(token, `repos/${repo}`)) as {
    id?: unknown;
    full_name?: unknown;
    description?: unknown;
  };
  if (
    !Number.isSafeInteger(data?.id) ||
    (data.id as number) <= 0 ||
    typeof data.full_name !== 'string' ||
    data.full_name.toLowerCase() !== repo.toLowerCase() ||
    (typeof data.description !== 'string' && data.description !== null)
  )
    throw new Error('Invalid GitHub repository response');
  return { id: data.id as number, fullName: data.full_name, description: data.description };
}

/** Create only after a complete organization listing shows the target is absent. */
export async function createRepositoryFromTemplate(
  gameId: string,
  template: string,
  creationId: string,
  token?: string,
): Promise<GithubRepository> {
  const repo = `progamestore-online/${gameId}`;
  validateRepo(repo);
  if (!/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(gameId)) throw new Error('Invalid game ID');
  if (!['template-realtime', 'template-turn-based', 'template-3d-persistent'].includes(template))
    throw new Error('Unknown template');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(creationId))
    throw new Error('Invalid creation ID');
  for (let page = 1; ; page++) {
    const repos = await github(
      token,
      `orgs/progamestore-online/repos?type=all&per_page=100&page=${page}`,
    );
    if (!Array.isArray(repos) || repos.some((entry) => !entry || typeof entry.name !== 'string'))
      throw new Error('Unable to check GitHub repositories');
    if (repos.some((entry) => entry.name.toLowerCase() === gameId))
      throw new Error('Repository already exists');
    if (repos.length < 100) break;
    if (page >= 100) throw new Error('Unable to check GitHub repositories');
  }
  const data = (await github(token, `repos/progamestore-online/${template}/generate`, 'POST', {
    owner: 'progamestore-online',
    name: gameId,
    description: `PGS creation ${creationId}`,
    private: false,
    include_all_branches: false,
  })) as { id?: unknown; full_name?: unknown; description?: unknown };
  if (
    !Number.isSafeInteger(data?.id) ||
    (data.id as number) <= 0 ||
    typeof data.full_name !== 'string' ||
    data.full_name.toLowerCase() !== repo ||
    data.description !== `PGS creation ${creationId}`
  )
    throw new Error('Invalid GitHub repository creation response');
  return { id: data.id as number, fullName: data.full_name, description: data.description };
}

/** Create one commit of text files and deletions, checking repository identity before every write. */
export async function commitCreationFiles(
  repo: string,
  repoId: number,
  changes: Array<{ path: string; content: string | null }>,
  token?: string,
  creationId?: string,
): Promise<string> {
  validateRepo(repo);
  if (creationId && !/^[0-9a-f-]{36}$/i.test(creationId)) throw new Error('Invalid creation ID');
  if (!Number.isSafeInteger(repoId) || repoId <= 0) throw new Error('Invalid GitHub repository ID');
  if (!changes.length) throw new Error('No files supplied');
  const paths = new Set<string>();
  for (const change of changes) {
    validatePath(change.path);
    if (paths.has(change.path)) throw new Error('Duplicate repository path');
    paths.add(change.path);
  }
  const write = async (path: string, method: string, body: unknown): Promise<unknown> => {
    const current = await readGithubRepository(repo, token);
    if (current.id !== repoId) throw new Error('GitHub repository identity changed');
    return github(token, path, method, body);
  };
  const entries: Array<{ path: string; mode: string; type: string; sha: string | null }> = [];
  for (const change of changes) {
    if (change.content === null) {
      entries.push({ path: change.path, mode: '100644', type: 'blob', sha: null });
      continue;
    }
    const bytes = new TextEncoder().encode(change.content);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const blob = (await write(`repos/${repo}/git/blobs`, 'POST', {
      content: btoa(binary),
      encoding: 'base64',
    })) as { sha?: unknown };
    if (typeof blob?.sha !== 'string' || !blob.sha) throw new Error('Invalid GitHub blob response');
    entries.push({ path: change.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const ref = (await github(token, `repos/${repo}/git/ref/heads/main`)) as {
      object?: { sha?: unknown };
    };
    const parent = ref?.object?.sha;
    if (typeof parent !== 'string' || !parent) throw new Error('Invalid GitHub ref response');
    const base = (await github(token, `repos/${repo}/git/commits/${parent}`)) as {
      tree?: { sha?: unknown };
    };
    if (typeof base?.tree?.sha !== 'string' || !base.tree.sha)
      throw new Error('Invalid GitHub commit response');
    const tree = (await write(`repos/${repo}/git/trees`, 'POST', {
      base_tree: base.tree.sha,
      tree: entries,
    })) as { sha?: unknown };
    if (typeof tree?.sha !== 'string' || !tree.sha) throw new Error('Invalid GitHub tree response');
    const commit = (await write(`repos/${repo}/git/commits`, 'POST', {
      message: creationId ? `Initialize game\n\nPGS-Creation: ${creationId}` : 'Initialize game',
      tree: tree.sha,
      parents: [parent],
    })) as { sha?: unknown };
    if (typeof commit?.sha !== 'string' || !commit.sha)
      throw new Error('Invalid GitHub commit response');
    try {
      await write(`repos/${repo}/git/refs/heads/main`, 'PATCH', { sha: commit.sha, force: false });
      return commit.sha;
    } catch (error) {
      if (!(error instanceof Error) || !/\((409|422)\)/.test(error.message) || attempt === 2)
        throw error;
    }
  }
  throw new Error('Unable to update main');
}

/** Enumerate the organization to distinguish absence from an unreadable 404. */
export async function findGithubRepository(
  gameId: string,
  token?: string,
): Promise<GithubRepository | null> {
  const repo = `progamestore-online/${gameId}`;
  validateRepo(repo);
  for (let page = 1; page <= 100; page++) {
    const result = await github(
      token,
      `orgs/progamestore-online/repos?type=all&per_page=100&page=${page}`,
    );
    if (!Array.isArray(result) || result.some((entry) => !entry || typeof entry.name !== 'string'))
      throw new Error('Unable to check GitHub repositories');
    if (result.some((entry) => entry.name.toLowerCase() === gameId.toLowerCase()))
      return readGithubRepository(repo, token);
    if (result.length < 100) return null;
  }
  throw new Error('Unable to check GitHub repositories');
}

/** Detect an initialization commit after an ambiguous branch-update response. */
export async function hasCreationCommit(
  repo: string,
  creationId: string,
  token?: string,
): Promise<boolean> {
  validateRepo(repo);
  if (!/^[0-9a-f-]{36}$/i.test(creationId)) throw new Error('Invalid creation ID');
  const expected = `Initialize game\n\nPGS-Creation: ${creationId}`;
  for (let page = 1; page <= 100; page++) {
    const result = await github(token, `repos/${repo}/commits?sha=main&per_page=100&page=${page}`);
    if (
      !Array.isArray(result) ||
      result.some((entry) => typeof entry?.commit?.message !== 'string')
    )
      throw new Error('Unable to inspect repository commits');
    if (result.some((entry) => entry.commit.message === expected)) return true;
    if (result.length < 100) return false;
  }
  throw new Error('Unable to inspect repository commits');
}

export interface ReleaseRun {
  id: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  html_url: string;
}

export interface TrustedReleaseWorkflow {
  releaseWorkflowPath: string;
  repoId: number;
  jobWorkflowRef: string;
  jobWorkflowSha: string;
}
export async function releaseSnapshot(
  repo: string,
  token?: string,
  trusted?: TrustedReleaseWorkflow,
) {
  validateRepo(repo);
  const ref = (await github(token, `repos/${repo}/git/ref/heads/main`)) as {
    object?: { sha?: unknown };
  };
  if (typeof ref?.object?.sha !== 'string' || !/^[a-f0-9]{40}$/i.test(ref.object.sha))
    throw new Error('Invalid main commit');
  const path = trusted?.releaseWorkflowPath;
  if (trusted && (!path || !/^\.github\/workflows\/[A-Za-z0-9_-]+\.ya?ml$/.test(path)))
    throw new Error('Invalid trusted release workflow');
  const workflow = path?.split('/').at(-1) ?? 'deploy.yml';
  const filter = trusted ? `&event=workflow_run&head_sha=${ref.object.sha}` : '';
  const data = (await github(
    token,
    `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=main&per_page=1${filter}`,
  )) as { workflow_runs?: unknown; total_count?: number };
  if (
    !Array.isArray(data?.workflow_runs) ||
    (trusted &&
      (data.workflow_runs.length > 1 ||
        !Number.isSafeInteger(data.total_count) ||
        (data.total_count ?? -1) < data.workflow_runs.length ||
        ((data.total_count ?? 0) > 0 && !data.workflow_runs.length)))
  )
    throw new Error('Invalid workflow runs');
  const run = data.workflow_runs[0] as ReleaseRun | undefined;
  if (
    run &&
    (!Number.isSafeInteger(run.id) ||
      run.id <= 0 ||
      !/^[a-f0-9]{40}$/i.test(run.head_sha) ||
      typeof run.status !== 'string' ||
      (run.conclusion !== null && typeof run.conclusion !== 'string') ||
      typeof run.html_url !== 'string')
  )
    throw new Error('Invalid workflow run');
  if (run && trusted) {
    const actual = run as ReleaseRun & {
      path?: string;
      event?: string;
      head_branch?: string;
      repository?: { id?: number };
      head_repository?: { id?: number };
      referenced_workflows?: Array<{ path?: string; sha?: string }>;
    };
    if (
      actual.path !== trusted.releaseWorkflowPath ||
      actual.event !== 'workflow_run' ||
      actual.head_branch !== 'main' ||
      actual.head_sha !== ref.object.sha ||
      actual.repository?.id !== trusted.repoId ||
      actual.head_repository?.id !== trusted.repoId ||
      !Array.isArray(actual.referenced_workflows) ||
      actual.referenced_workflows.length !== 1 ||
      actual.referenced_workflows[0]?.path !== trusted.jobWorkflowRef ||
      actual.referenced_workflows[0]?.sha !== trusted.jobWorkflowSha ||
      actual.html_url !== `https://github.com/${repo}/actions/runs/${actual.id}`
    )
      throw new Error('Unverified trusted release run');
  }
  return {
    mainSha: ref.object.sha,
    run: run
      ? {
          id: run.id,
          head_sha: run.head_sha,
          status: run.status,
          conclusion: run.conclusion,
          html_url: run.html_url,
        }
      : null,
  };
}

export async function releaseFailure(repo: string, runId: number, token?: string) {
  validateRepo(repo);
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error('Invalid run');
  const data = (await github(token, `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`)) as {
    jobs?: unknown;
  };
  if (!Array.isArray(data?.jobs)) throw new Error('Invalid jobs');
  for (const job of data.jobs) {
    if (!Array.isArray(job?.steps)) throw new Error('Invalid job steps');
    const step = job.steps.find((item: { conclusion?: string }) => item.conclusion === 'failure');
    if (step) {
      if (
        typeof step.name !== 'string' ||
        !Number.isSafeInteger(
          job.check_run_url ? Number(String(job.check_run_url).split('/').pop()) : NaN,
        )
      )
        throw new Error('Invalid job');
      const checkId = Number(String(job.check_run_url).split('/').pop());
      let logMessage: string | undefined;
      if (Number.isSafeInteger(job.id) && job.id > 0 && token) {
        try {
          const response = await fetch(
            `https://api.github.com/repos/${repo}/actions/jobs/${job.id}/logs`,
            {
              headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'progamestore-mcp',
              },
              redirect: 'manual',
            },
          );
          const location = response.headers.get('location');
          if (response.status >= 300 && response.status < 400 && location) {
            const url = new URL(location);
            if (
              url.protocol !== 'https:' ||
              !(
                url.hostname.endsWith('.actions.githubusercontent.com') ||
                url.hostname.endsWith('.blob.core.windows.net')
              )
            )
              throw new Error('Invalid log location');
            const logs = await fetch(url, { redirect: 'error' });
            if (logs.ok) {
              const content = await logs.text();
              logMessage = content
                .slice(-100000)
                .split('\n')
                .reverse()
                .find((line) => line.includes('##[error]'))
                ?.split('##[error]')
                .pop()
                ?.trim();
            }
          }
        } catch {
          /* failure detail remains unavailable */
        }
      }
      const annotations = await github(
        token,
        `repos/${repo}/check-runs/${checkId}/annotations?per_page=100`,
      );
      if (!Array.isArray(annotations)) throw new Error('Invalid annotations');
      const annotationMessage = annotations
        .map((item: { message?: unknown }) => item?.message)
        .find((value: unknown) => typeof value === 'string');
      const message = logMessage ?? annotationMessage;
      // Only expose known-safe exit codes. Other messages can contain arbitrary secrets.
      const safe =
        typeof message === 'string'
          ? /^Process completed with exit code (\d{1,3})\.?$/.exec(message.trim())
          : null;
      return {
        step: step.name,
        message: safe
          ? `Process completed with exit code ${safe[1]}.`
          : message
            ? '[redacted]'
            : 'No failure message available.',
      };
    }
  }
  return null;
}
