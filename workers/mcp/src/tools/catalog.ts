import type { GameRecord } from '../game-registry.js';
import { knownLegacyGame } from '../legacy-adoption-policy.js';

export const templates = ['template-realtime', 'template-turn-based', 'template-3d-persistent'];
export const fixedGames: GameRecord[] = ['chess', 'checkers', 'pong', 'minecrast', 'roblix'].map(
  (id) => ({
    id,
    name: id[0].toUpperCase() + id.slice(1),
    repo: `progamestore-online/${id}`,
    ownerId: null,
    state: 'unknown',
    createdAt: null,
  }),
);

export interface Registry {
  listGames(): Promise<GameRecord[]>;
}

export async function listGames(registry: Registry): Promise<GameRecord[]> {
  const records = await registry.listGames();
  const fixedIds = new Set(fixedGames.map((game) => game.id));
  const legacyInfluenca: GameRecord[] = records.some((game) => game.id === 'influenca')
    ? []
    : [
        {
          ...knownLegacyGame('influenca')!,
          ownerId: null,
          state: 'unknown',
          createdAt: null,
        },
      ];
  return [
    ...fixedGames,
    ...legacyInfluenca,
    ...records.filter((game) => !fixedIds.has(game.id)),
  ].map((game) => ({
    ...game,
    state: typeof game.state === 'string' && game.state.trim() ? game.state : 'unknown',
  }));
}

export async function gameInfo(registry: Registry, id: string): Promise<GameRecord> {
  const game = (await listGames(registry)).find((entry) => entry.id === id);
  if (!game) throw new Error('Unknown game');
  return game;
}
