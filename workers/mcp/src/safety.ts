// Original work for progamestore-online/platform.

/** Reject paths that could escape a game repository or alter GitHub workflows. */
export function validateWritePath(path: string): void {
  let decoded = path;
  try {
    for (let i = 0; i < 5; i++) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    throw new Error('Invalid or protected repository path');
  }
  if (decoded !== path && decoded.includes('%'))
    throw new Error('Invalid or protected repository path');
  path = decoded;
  if (
    !path ||
    path.startsWith('/') ||
    path.includes('\\') ||
    [...path].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    path.split('/').some((part) => !part || part === '.' || part === '..') ||
    path
      .split('/')
      .some((part) => part.toLowerCase() === '.github' || part.toLowerCase() === '.git')
  ) {
    throw new Error('Invalid or protected repository path');
  }
}

/** Writes are disabled unless explicitly enabled and confirmed by the caller. */
export function requireWritePermission(readOnly: string | undefined, confirm: boolean): void {
  if (readOnly === '1') throw new Error('MCP is read-only');
  if (!confirm) throw new Error('Confirmation required');
}

const reservedGameIds = new Set([
  'platform',
  'marketing',
  'storefront',
  'admin',
  'auth',
  'mcp',
  'template-realtime',
  'template-turn-based',
  'template-3d-persistent',
  'chess',
  'checkers',
  'pong',
  'minecrast',
  'roblix',
]);

/** Ownership must come from the server's creation record, not caller input. */
export function requireGameOwner(
  userId: string | undefined,
  gameId: string,
  record: { id: string; ownerId: string | null } | null | undefined,
): void {
  if (!userId) throw new Error('Authentication required');
  if (!/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(gameId) || reservedGameIds.has(gameId)) {
    throw new Error('Protected or invalid game ID');
  }
  if (!record || record.id !== gameId || record.ownerId !== userId) {
    throw new Error('Game ownership required');
  }
}

export function requireCreator(userId: string | undefined, creatorIds: string | undefined): void {
  if (!userId) throw new Error('Authentication required');
  if (
    !creatorIds
      ?.split(',')
      .map((id) => id.trim())
      .filter(Boolean)
      .includes(userId)
  ) {
    throw new Error('Game creation is not enabled for this user');
  }
}
