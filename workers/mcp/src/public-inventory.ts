export interface PublicGame {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
}

export async function publicInventory(
  request: Request,
  registry: { listPublishedGames(): Promise<PublicGame[]> },
): Promise<Response> {
  if (request.method !== 'GET')
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  try {
    const games = await registry.listPublishedGames();
    return Response.json({ games }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json(
      { error: 'Inventory unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
