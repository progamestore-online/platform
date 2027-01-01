/** Operator-controlled hold for exactly one game's trusted release admission.
 * An empty or malformed explicit scope is fail-closed, not a way to clear it. */
export interface RecoveryMaintenanceConfig {
  TRUSTED_PUBLISHER_ENABLED?: string;
  TRUSTED_PUBLISHER_RECOVERY_GAME_ID?: string;
}
const gameIdPattern = /^[a-z][a-z0-9-]{0,46}[a-z0-9]$/;

export function recoveryMaintenancePaused(
  config: RecoveryMaintenanceConfig,
  gameId: string,
): boolean {
  const scope = config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID;
  return scope !== undefined && (!gameIdPattern.test(scope) || scope === gameId);
}

/** Global emergency stop remains supported. Scoped maintenance must match the
 * reviewed policy game; no unrelated release is paused by a valid scope. */
export function recoveryPublicationIsolated(
  config: RecoveryMaintenanceConfig,
  gameId: string,
): boolean {
  const scope = config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID;
  if (scope !== undefined && (!gameIdPattern.test(scope) || scope !== gameId)) return false;
  return (
    config.TRUSTED_PUBLISHER_ENABLED === 'false' ||
    (config.TRUSTED_PUBLISHER_ENABLED === 'true' && scope === gameId)
  );
}
