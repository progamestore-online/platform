import { listRepoFiles, readRepoFile, validatePath, validateRepo } from '../github.js';
import { gameInfo, type Registry } from './catalog.js';

export async function gameRepo(registry: Registry, id: string): Promise<string> {
  const game = await gameInfo(registry, id);
  validateRepo(game.repo);
  return game.repo;
}

export async function listFiles(registry: Registry, id: string, token?: string): Promise<string[]> {
  return listRepoFiles(await gameRepo(registry, id), token);
}

export async function readFile(registry: Registry, id: string, path: string, token?: string) {
  validatePath(path);
  return readRepoFile(await gameRepo(registry, id), path, token);
}

export async function searchFiles(
  registry: Registry,
  id: string,
  query: string,
  token?: string,
): Promise<string[]> {
  if (!query) throw new Error('Search query is required');
  return (await listFiles(registry, id, token)).filter((path) =>
    path.toLowerCase().includes(query.toLowerCase()),
  );
}
