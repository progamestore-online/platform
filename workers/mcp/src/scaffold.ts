// Original work for progamestore-online/platform.

const rooms = {
  'template-realtime': { binding: 'ROOM', className: 'RoomDO' },
  'template-turn-based': { binding: 'GAME', className: 'GameDO' },
  'template-3d-persistent': { binding: 'WORLD', className: 'WorldDO' },
} as const;

export type Template = keyof typeof rooms;

/** Substitute only validated values into fixed scaffold files. */
export function renderScaffold(source: string, gameId: string, template: Template): string {
  if (!/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(gameId)) {
    throw new Error('Invalid game ID');
  }
  if (!Object.hasOwn(rooms, template)) throw new Error('Unknown template');
  const room = rooms[template];
  return source
    .replaceAll('{{GAME_ID}}', gameId)
    .replaceAll('{{BINDING_NAME}}', room.binding)
    .replaceAll('{{CLASS_NAME}}', room.className);
}
