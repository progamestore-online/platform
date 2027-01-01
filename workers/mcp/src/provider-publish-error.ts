/** Fixed provider stages safe to disclose only after the trusted release gate.
 * Never include a URL, provider response body, credential or raw exception. */
export type ProviderPublishStage =
  | 'VERIFY_TARGET'
  | 'STORE_RELOAD'
  | 'ARTIFACT_REVALIDATE'
  | 'ACTIVE_TARGET_PREFLIGHT'
  | 'VERSION_METADATA'
  | 'ASSET_MANIFEST'
  | 'ASSET_SESSION'
  | 'ASSET_BUCKET'
  | 'VERSION_UPLOAD'
  | 'ACTIVE_TARGET_AFTER_UPLOAD'
  | 'VERSION_CHECKPOINT'
  | 'ACTIVATION'
  | 'DEPLOYMENT_READBACK'
  | 'PUBLIC_ASSET_READBACK';

export class ProviderPublishError extends Error {
  readonly stage: ProviderPublishStage;
  readonly httpStatus?: number;
  constructor(stage: ProviderPublishStage, httpStatus?: number) {
    super(`Provider publish failed: ${stage}`);
    this.stage = stage;
    if (
      httpStatus !== undefined &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 400 &&
      httpStatus <= 599
    )
      this.httpStatus = httpStatus;
  }
}
