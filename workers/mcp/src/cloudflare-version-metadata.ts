import type { RegisteredBinding } from './trusted-release.js';

/** Values originate in independent trusted registration, never the artifact or request. */
export interface RegisteredVersionIdentity {
  mainModule: string;
  workerName: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  bindings: RegisteredBinding[];
  assetConfig: {
    html_handling: 'auto-trailing-slash' | 'force-trailing-slash' | 'drop-trailing-slash' | 'none';
    not_found_handling: 'none' | '404-page' | 'single-page-application';
    run_worker_first: boolean | string[];
  };
}
/** Construct metadata only; this function neither uploads a version nor deploys. */
export function createAssetVersionMetadata(
  identity: RegisteredVersionIdentity,
  completionJwt: string,
) {
  const c = identity.assetConfig;
  if (
    !completionJwt ||
    !/^[A-Za-z0-9_./-]{1,240}\.(js|mjs)$/.test(identity.mainModule) ||
    identity.mainModule.split('/').some((p) => !p || p === '.' || p === '..') ||
    !/^\d{4}-\d{2}-\d{2}$/.test(identity.compatibilityDate) ||
    !Array.isArray(identity.compatibilityFlags) ||
    identity.compatibilityFlags.some((f) => !/^[a-z0-9_]+$/.test(f)) ||
    new Set(identity.compatibilityFlags).size !== identity.compatibilityFlags.length ||
    !Array.isArray(identity.bindings) ||
    !c ||
    !['auto-trailing-slash', 'force-trailing-slash', 'drop-trailing-slash', 'none'].includes(
      c.html_handling,
    ) ||
    !['none', '404-page', 'single-page-application'].includes(c.not_found_handling)
  )
    throw new Error('Invalid registered version identity');
  if (
    typeof c.run_worker_first !== 'boolean' &&
    (!Array.isArray(c.run_worker_first) ||
      !c.run_worker_first.length ||
      c.run_worker_first.length > 100 ||
      c.run_worker_first.some(
        (p) => typeof p !== 'string' || !/^!?\/[A-Za-z0-9_./*~-]*$/.test(p),
      ) ||
      !c.run_worker_first.some((p) => !p.startsWith('!')))
  )
    throw new Error('Invalid asset routing');
  const names = new Set<string>();
  const bindings = identity.bindings.map((b) => {
    if (!b || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.name) || names.has(b.name))
      throw new Error('Invalid binding');
    names.add(b.name);
    switch (b.type) {
      case 'assets':
        return { type: b.type, name: b.name };
      case 'secret_text':
        // Exact same-name inheritance; never read or upload a secret value.
        if (Object.keys(b).some((key) => key !== 'name' && key !== 'type'))
          throw new Error('Invalid secret binding');
        return { type: 'inherit', name: b.name, version_id: 'latest' };
      case 'service':
        if (!b.service || !b.environment || (b.entrypoint !== undefined && !b.entrypoint))
          throw new Error('Invalid service binding');
        return {
          type: b.type,
          name: b.name,
          service: b.service,
          environment: b.environment,
          ...(b.entrypoint === undefined ? {} : { entrypoint: b.entrypoint }),
        };
      case 'kv_namespace':
        if (!b.namespace_id) throw new Error('Invalid KV binding');
        return { type: b.type, name: b.name, namespace_id: b.namespace_id };
      case 'durable_object_namespace':
        if (
          !b.class_name ||
          !b.script_name ||
          !/^[a-f0-9]{32}$/.test(b.namespace_id) ||
          !identity.workerName
        )
          throw new Error('Invalid Durable Object binding');
        // The provider-assigned namespace ID is readback-only. For a class on
        // this same Worker the documented upload uses class_name without script_name.
        // No migration or namespace provisioning/rebinding is part of a version upload.
        return {
          type: b.type,
          name: b.name,
          class_name: b.class_name,
          ...(b.script_name === identity.workerName ? {} : { script_name: b.script_name }),
        };
      default:
        throw new Error('Invalid binding type');
    }
  });
  if (bindings.filter((b) => b.type === 'assets').length !== 1)
    throw new Error('Asset binding required');
  return {
    main_module: identity.mainModule,
    compatibility_date: identity.compatibilityDate,
    compatibility_flags: [...identity.compatibilityFlags],
    bindings,
    assets: {
      jwt: completionJwt,
      config: {
        html_handling: c.html_handling,
        not_found_handling: c.not_found_handling,
        run_worker_first: Array.isArray(c.run_worker_first)
          ? [...c.run_worker_first]
          : c.run_worker_first,
      },
    },
  };
}
