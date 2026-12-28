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
): Promise<{ encoding: 'base64'; content: string; size: number; sizeLimit: number }> {
  validateRepo(repo);
  validatePath(path);
  const files = await listRepoFiles(repo, token);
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
  return { encoding: 'base64', content, size: data.size, sizeLimit: MAX_FILE_SIZE };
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
  changes: Array<{ path: string; content: string | null }>,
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
    const tree = (await github(token, `repos/${repo}/git/trees`, 'POST', {
      base_tree: commit.tree.sha,
      tree: changes.map(({ path, content }) => ({
        path,
        mode: '100644',
        type: 'blob',
        ...(content === null ? { sha: null } : { sha: content }),
      })),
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
