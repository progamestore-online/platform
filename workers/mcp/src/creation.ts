import { renderScaffold, scaffoldFiles, type Template } from './scaffold.js';

/** Render the fixed set of template files into the first game commit. */
export function renderCreationFiles(
  source: Record<string, string>,
  id: string,
  name: string,
  template: Template,
): Record<string, string | null> {
  const required = [
    'package.json',
    'web/package.json',
    'web/index.html',
    'web/src/App.tsx',
    'CLAUDE.md',
    'LICENSE',
  ];
  for (const path of required)
    if (typeof source[path] !== 'string') throw new Error(`Missing template file: ${path}`);
  const root = JSON.parse(source['package.json'].replaceAll('APPNAME', id));
  root.devDependencies = { ...root.devDependencies, wrangler: '4.94.0' };
  const web = JSON.parse(source['web/package.json'].replaceAll('APPNAME', id));
  web.scripts.test = 'vitest run --passWithNoTests';
  const escaped = name
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('{', '&#123;')
    .replaceAll('}', '&#125;');
  const app = source['web/src/App.tsx']
    .replaceAll("'APPNAME'", JSON.stringify(id))
    .replaceAll('APPNAME', () => escaped);
  const files: Record<string, string | null> = {
    'package.json': `${JSON.stringify(root, null, 2)}\n`,
    'web/package.json': `${JSON.stringify(web, null, 2)}\n`,
    'web/index.html': source['web/index.html'].replaceAll('APPNAME', () => escaped),
    'web/src/App.tsx': app,
    'CLAUDE.md': source['CLAUDE.md']
      .replaceAll('APPNAME.progamestore.online', `${id}.progamestore.online`)
      .replaceAll('APPNAME', () => name),
    LICENSE: source.LICENSE.replaceAll('APPNAME', () => name),
    '.github/workflows/ci.yml': null,
  };
  for (const [path, content] of Object.entries(scaffoldFiles))
    files[path] = renderScaffold(content, id, template);
  return files;
}

export interface CreationStatusRecord {
  creationId: string;
  gameId: string;
  ownerId: string;
  state: string;
  reserveStep: string;
  repoStep: string;
  scaffoldStep: string;
  ownerStep: string;
  error: string | null;
}

type StatusMark = '+' | '~' | '-' | 'unknown';

/** Read creation progress and independently report unreadable external state as unknown. */
export async function creationStatus(
  store: { getCreation(id: string): Promise<CreationStatusRecord | null> },
  creationId: string,
  userId: string | undefined,
  token: string | undefined,
  fetcher: typeof fetch = fetch,
) {
  if (!userId) throw new Error('Authentication required');
  const record = await store.getCreation(creationId);
  if (!record || record.ownerId !== userId) throw new Error('Unknown creation');
  if (!/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(record.gameId)) throw new Error('Invalid game ID');
  const mark = (value: string): StatusMark =>
    value === 'done' ? '+' : value === 'already' ? '~' : value === 'failed' ? '-' : 'unknown';
  let address: 'answers' | 'not answering' | 'unknown' = 'unknown';
  try {
    const response = await fetcher(`https://${record.gameId}.progamestore.online/`, {
      redirect: 'manual',
    });
    address = [521, 522, 523, 530].includes(response.status) ? 'not answering' : 'answers';
  } catch {
    /* unknown */
  }
  let firstRelease: { status: string; conclusion: string | null; url: string | null } | 'unknown' =
    'unknown';
  if (token) {
    try {
      const runs: Array<{
        status: string;
        conclusion: string | null;
        html_url: string | null;
        created_at: string;
      }> = [];
      for (let page = 1; ; page++) {
        const response = await fetcher(
          `https://api.github.com/repos/progamestore-online/${record.gameId}/actions/workflows/deploy.yml/runs?per_page=100&page=${page}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/vnd.github+json',
              'User-Agent': 'progamestore-mcp',
            },
            redirect: 'error',
          },
        );
        if (!response.ok) throw new Error('unavailable');
        const data = (await response.json()) as { workflow_runs?: unknown };
        if (!Array.isArray(data?.workflow_runs)) throw new Error('invalid');
        for (const run of data.workflow_runs) {
          if (
            !run ||
            typeof run.status !== 'string' ||
            (run.conclusion !== null && typeof run.conclusion !== 'string') ||
            (run.html_url !== null && typeof run.html_url !== 'string') ||
            typeof run.created_at !== 'string' ||
            !Number.isFinite(Date.parse(run.created_at))
          )
            throw new Error('invalid');
          runs.push(run);
        }
        if (data.workflow_runs.length < 100) break;
        if (page >= 100) throw new Error('too many runs');
      }
      runs.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      if (runs[0])
        firstRelease = {
          status: runs[0].status,
          conclusion: runs[0].conclusion,
          url: runs[0].html_url,
        };
    } catch {
      /* unknown */
    }
  }
  return {
    creationId: record.creationId,
    gameId: record.gameId,
    state: record.state,
    steps: {
      reserve: mark(record.reserveStep),
      repository: mark(record.repoStep),
      scaffold: mark(record.scaffoldStep),
      owner: mark(record.ownerStep),
    },
    error: record.error,
    firstRelease,
    address,
  };
}

export interface CreationProgress {
  creationId: string;
  gameId: string;
  name: string;
  template: string;
  ownerId: string;
  state: 'running' | 'failed' | 'complete';
  reserveStep: 'pending' | 'done' | 'already' | 'failed';
  repoStep: 'pending' | 'done' | 'already' | 'failed';
  scaffoldStep: 'pending' | 'done' | 'already' | 'failed';
  ownerStep: 'pending' | 'done' | 'already' | 'failed';
  repoId: number | null;
  error: string | null;
}

export interface CreationOperations {
  save(record: CreationProgress): Promise<void>;
  findRepository(gameId: string): Promise<{ id: number; description: string | null } | null>;
  createRepository(record: CreationProgress): Promise<{ id: number; description: string | null }>;
  ensureScaffold(record: CreationProgress): Promise<'done' | 'already'>;
  ensureOwner(record: CreationProgress): Promise<'done' | 'already'>;
}

/** Retry initialization conflicts while checking the same persisted repository on each attempt. */
export async function retryRepositoryInitialization<T>(
  repositoryId: number,
  readIdentity: () => Promise<{ id: number }>,
  operation: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      if ((await readIdentity()).id !== repositoryId)
        throw new Error('Repository identity changed');
      return await operation();
    } catch (error) {
      if (!(error instanceof Error) || !/\(409\)/.test(error.message)) throw error;
      if (attempt === 5)
        throw new Error('Repository initialization failed after 5 attempts (last status 409)');
      await sleep(Math.min(2000 * 2 ** (attempt - 1), 30000));
    }
  }
  throw new Error('Repository initialization failed');
}

/** Run one reserved creation, persisting each completed step and failing closed on uncertainty. */
export async function runCreation(
  record: CreationProgress,
  ops: CreationOperations,
): Promise<void> {
  if (record.state !== 'running') return;
  let active: 'repoStep' | 'scaffoldStep' | 'ownerStep' = 'repoStep';
  try {
    const existing = await ops.findRepository(record.gameId);
    if (record.repoId !== null) {
      if (!existing || existing.id !== record.repoId)
        throw new Error('Repository identity changed');
      if (record.repoStep === 'failed' || record.repoStep === 'pending') {
        record.repoStep = 'already';
        await ops.save(record);
      }
    } else if (existing) {
      if (existing.description !== `PGS creation ${record.creationId}`)
        throw new Error('Existing repository does not belong to this creation');
      record.repoId = existing.id;
      record.repoStep = 'already';
      await ops.save(record);
    } else {
      const created = await ops.createRepository(record);
      if (
        !Number.isSafeInteger(created.id) ||
        created.id <= 0 ||
        created.description !== `PGS creation ${record.creationId}`
      )
        throw new Error('Invalid created repository');
      record.repoId = created.id;
      record.repoStep = 'done';
      await ops.save(record);
    }
    active = 'scaffoldStep';
    if (record.scaffoldStep !== 'done' && record.scaffoldStep !== 'already') {
      record.scaffoldStep = await ops.ensureScaffold(record);
      await ops.save(record);
    }
    active = 'ownerStep';
    if (record.ownerStep !== 'done' && record.ownerStep !== 'already') {
      record.ownerStep = await ops.ensureOwner(record);
      await ops.save(record);
    }
    record.state = 'complete';
    record.error = null;
    await ops.save(record);
  } catch (error) {
    record[active] = 'failed';
    record.state = 'failed';
    record.error = error instanceof Error ? error.message : 'Creation failed';
    await ops.save(record);
  }
}
