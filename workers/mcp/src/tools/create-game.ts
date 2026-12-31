import type { GameRecord } from '../game-registry.js';
import { checkTemplateReady } from '../github.js';
import { requireCreator, requireWritePermission } from '../safety.js';
import { renderScaffold, scaffoldFiles, type Template } from '../scaffold.js';

const reserved = new Set([
  'platform',
  'marketing',
  'storefront',
  'admin',
  'auth',
  'mcp',
  'chess',
  'checkers',
  'pong',
  'minecrast',
  'roblix',
  'template',
  'www',
  'api',
]);

export interface CreateGameInput {
  id: string;
  name: string;
  description: string;
  category: string;
  template: Template;
  dry_run: boolean;
  confirm?: boolean;
}

export async function createGame(
  input: CreateGameInput,
  userId: string | undefined,
  creatorIds: string | undefined,
  registry: {
    listGames(): Promise<GameRecord[]>;
    startCreation?(input: {
      gameId: string;
      name: string;
      template: string;
      description?: string;
      category?: string;
      ownerId: string;
    }): Promise<{ creationId: string }>;
  },
  token: string | undefined,
  fetcher: typeof fetch = fetch,
  readOnly?: string,
) {
  requireCreator(userId, creatorIds);
  if (!input.dry_run) requireWritePermission(readOnly, input.confirm === true);
  if (!/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(input.id)) throw new Error('Invalid game ID');
  if (reserved.has(input.id) || input.id.startsWith('template-'))
    throw new Error('Reserved game ID');
  if (!input.name.trim() || !input.description.trim() || !input.category.trim())
    throw new Error('Name, description and category are required');
  const files = Object.fromEntries(
    Object.entries(scaffoldFiles).map(([path, source]) => [
      path,
      renderScaffold(source, input.id, input.template),
    ]),
  );
  if (!input.dry_run) {
    if (!registry.startCreation) throw new Error('Creation service unavailable');
    const creation = await registry.startCreation({
      gameId: input.id,
      name: input.name,
      template: input.template,
      description: input.description,
      category: input.category,
      ownerId: userId as string,
    });
    return { dry_run: false, creation_id: creation.creationId };
  }
  let records: GameRecord[];
  try {
    records = await registry.listGames();
    if (!Array.isArray(records)) throw new Error();
  } catch {
    throw new Error('Unable to read game registry');
  }
  if (records.some((record) => record.id.toLowerCase() === input.id))
    throw new Error('Game ID already recorded');
  if (!token) throw new Error('Unable to check GitHub repositories');
  // Enumerate the organization rather than interpreting a GitHub 404 as proof of absence.
  let found = false;
  try {
    for (let page = 1; ; page++) {
      const response = await fetcher(
        `https://api.github.com/orgs/progamestore-online/repos?type=all&per_page=100&page=${page}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'progamestore-mcp',
          },
          redirect: 'error',
        },
      );
      if (!response.ok) throw new Error();
      const repos: unknown = await response.json();
      if (!Array.isArray(repos) || repos.some((repo) => !repo || typeof repo.name !== 'string'))
        throw new Error();
      if (repos.some((repo) => repo.name.toLowerCase() === input.id)) found = true;
      if (repos.length < 100) break;
      if (page >= 100) throw new Error();
    }
  } catch {
    throw new Error('Unable to check GitHub repositories');
  }
  if (found) throw new Error('Repository already exists');
  const template = await checkTemplateReady('progamestore-online', input.template, token, fetcher);
  if (!template.ready) throw new Error(template.reason);
  // Cloudflare's wildcard DNS means an unused address still resolves.
  let status: number;
  try {
    const response = await fetcher(`https://${input.id}.progamestore.online/`, {
      redirect: 'manual',
    });
    status = response.status;
  } catch {
    throw new Error('Unable to check game address');
  }
  if (![521, 522, 523, 530].includes(status)) throw new Error('Game address already answers');
  return {
    dry_run: true,
    game: {
      id: input.id,
      name: input.name,
      description: input.description,
      category: input.category,
      template: input.template,
      ownerId: userId,
    },
    repository: `progamestore-online/${input.id}`,
    address: `https://${input.id}.progamestore.online/`,
    steps: [
      'Create repository from template',
      'Commit scaffold and game metadata',
      'Record game ownership',
      'Deploy and verify the live build',
    ],
    files,
  };
}
