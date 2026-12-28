export interface AuditDetails {
  gameId?: string;
  paths?: string[];
  sha?: string;
}

export interface AuditStore {
  addAudit(userId: string, action: string, outcome: string, details?: AuditDetails): Promise<void>;
  listAudit(userId: string): Promise<Array<Record<string, string | null>>>;
}

export async function audited<T>(
  store: AuditStore,
  userId: string,
  action: string,
  work: () => Promise<T>,
  details?: AuditDetails,
): Promise<T> {
  try {
    const value = await work();
    const sha =
      value && typeof value === 'object' && 'sha' in value && typeof value.sha === 'string'
        ? value.sha
        : undefined;
    await store.addAudit(userId, action, 'success', { ...details, sha });
    return value;
  } catch (error) {
    await store.addAudit(userId, action, 'refused or failed', details);
    throw error;
  }
}
