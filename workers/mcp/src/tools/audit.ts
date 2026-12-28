export interface AuditStore {
  addAudit(userId: string, action: string, outcome: string): Promise<void>;
  listAudit(userId: string): Promise<Array<Record<string, string | null>>>;
}

export async function audited<T>(
  store: AuditStore,
  userId: string,
  action: string,
  work: () => Promise<T>,
): Promise<T> {
  try {
    const value = await work();
    await store.addAudit(userId, action, 'success');
    return value;
  } catch (error) {
    await store.addAudit(userId, action, 'refused or failed');
    throw error;
  }
}
