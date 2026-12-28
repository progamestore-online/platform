/** Identity returned by the PGS authentication service. */
export interface PgsIdentity {
  id: string;
  name: string | null;
}

/** Verify a browser session using the cookie accepted by the PGS auth service. */
export async function verifyPgsSession(
  cookie: string,
  fetcher: typeof fetch = fetch,
): Promise<PgsIdentity> {
  if (!cookie || /[\r\n;]/.test(cookie)) throw new Error('Authentication required');
  let response: Response;
  try {
    response = await fetcher('https://auth.progamestore.online/me', {
      headers: { Cookie: `pgs_token=${cookie}` },
      redirect: 'error',
    });
  } catch {
    throw new Error('Authentication service unavailable');
  }
  if (response.status === 401 || response.status === 403)
    throw new Error('Authentication required');
  if (!response.ok) throw new Error('Authentication service unavailable');
  const body: unknown = await response.json().catch(() => null);
  if (
    !body ||
    typeof body !== 'object' ||
    !('id' in body) ||
    typeof body.id !== 'string' ||
    !body.id
  ) {
    throw new Error('Invalid identity response');
  }
  const name = 'name' in body && typeof body.name === 'string' ? body.name : null;
  return { id: body.id, name };
}

export function creatorEligible(id: string, creatorIds: string | undefined): boolean {
  return !!creatorIds
    ?.split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .includes(id);
}

/** Resolve whoami from the auth service, rejecting an identity change within a grant. */
export async function whoami(
  auth: { fetch: typeof fetch },
  token: string,
  subject: string | undefined,
  creatorIds: string | undefined,
) {
  const me = await verifyPgsSession(token, auth.fetch.bind(auth));
  if (!subject || me.id !== subject) throw new Error('Invalid identity response');
  return { id: me.id, name: me.name, canCreateGames: creatorEligible(me.id, creatorIds) };
}
