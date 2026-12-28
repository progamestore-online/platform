import {
  commitFiles,
  createBlob,
  type FileChange,
  listRepoFiles,
  readRepoFile,
  validatePath,
  validateRepo,
  WRITE_CALL_LIMIT,
  WRITE_FILE_LIMIT,
} from '../github.js';
import { requireGameOwner, requireWritePermission, validateWritePath } from '../safety.js';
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

export async function searchFiles(registry: Registry, id: string, query: string, token?: string) {
  if (!query) throw new Error('Search query is required');
  const repo = await gameRepo(registry, id);
  const paths = await listRepoFiles(repo, token);
  const needle = query.toLowerCase();
  const pathMatches = paths.filter((path) => path.toLowerCase().includes(needle));
  const matches: Array<{ path: string; lineNumber: number; line: string }> = [];
  const fileLimit = 50;
  const matchLimit = 100;
  let matchLimitReached = false;
  for (const path of paths.slice(0, fileLimit)) {
    const file = await readRepoFile(repo, path, token, paths);
    if (file.encoding !== 'utf-8') continue;
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(needle)) {
        if (matches.length === matchLimit) {
          matchLimitReached = true;
          break;
        }
        matches.push({ path, lineNumber: i + 1, line: lines[i] });
      }
    }
    if (matchLimitReached) break;
  }
  return {
    pathMatches,
    matches,
    fileLimit,
    matchLimit,
    fileLimitReached: paths.length > fileLimit,
    matchLimitReached,
  };
}

export async function writeFiles(
  registry: Registry,
  userId: string,
  id: string,
  files: FileChange[],
  readOnly?: string,
  token?: string,
) {
  requireWritePermission(readOnly, true);
  const game = await gameInfo(registry, id);
  requireGameOwner(userId, id, game);
  validateRepo(game.repo);
  if (!files.length || files.length > 100) throw new Error('Provide 1 to 100 files');
  const seen = new Set<string>();
  let total = 0;
  const encoded = files.map((file) => {
    validateWritePath(file.path);
    if (seen.has(file.path)) throw new Error('Duplicate path');
    seen.add(file.path);
    let bytes: Uint8Array;
    if (file.encoding === 'text') bytes = new TextEncoder().encode(file.content);
    else if (file.encoding === 'base64') {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.content))
        throw new Error('Invalid base64');
      bytes = Uint8Array.from(atob(file.content), (c) => c.charCodeAt(0));
    } else throw new Error('Invalid encoding');
    total += bytes.length;
    if (bytes.length > WRITE_FILE_LIMIT || total > WRITE_CALL_LIMIT)
      throw new Error('Write size limit exceeded');
    return file;
  });
  const changes: Array<{ path: string; content?: string; sha?: string | null }> = [];
  for (let i = 0; i < encoded.length; i += 4) {
    const batch = await Promise.all(
      encoded
        .slice(i, i + 4)
        .map(async (file) =>
          file.encoding === 'text'
            ? { path: file.path, content: file.content }
            : { path: file.path, sha: await createBlob(game.repo, file.content, token) },
        ),
    );
    changes.push(...batch);
  }
  return { sha: await commitFiles(game.repo, changes, token) };
}

export async function deleteFile(
  registry: Registry,
  userId: string,
  id: string,
  path: string,
  dryRun: boolean,
  confirm: boolean,
  readOnly?: string,
  token?: string,
) {
  requireWritePermission(readOnly, dryRun || confirm);
  const game = await gameInfo(registry, id);
  requireGameOwner(userId, id, game);
  validateRepo(game.repo);
  validateWritePath(path);
  if (!(await listRepoFiles(game.repo, token)).includes(path)) throw new Error('File not found');
  if (dryRun) return { dryRun: true };
  return { sha: await commitFiles(game.repo, [{ path, sha: null }], token) };
}
