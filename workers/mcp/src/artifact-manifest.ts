/** Bounded explicit artifact layout. Paths in the archive are relative to modules/ or assets/. */
export interface ArtifactFile {
  path: string;
  bytes: Uint8Array;
  sha256: string;
  contentType: string;
}
export interface ParsedArtifact {
  modules: ArtifactFile[];
  assets: ArtifactFile[];
}
const types: Record<string, string> = {
  js: 'text/javascript',
  mjs: 'text/javascript',
  wasm: 'application/wasm',
  html: 'text/html',
  css: 'text/css',
  json: 'application/json',
  webmanifest: 'application/manifest+json',
  txt: 'text/plain',
  map: 'application/json',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  ico: 'image/x-icon',
  avif: 'image/avif',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  glb: 'model/gltf-binary',
};
function assetExtension(path: string): string | undefined {
  const filename = path.split('/').pop() ?? '';
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : undefined;
}

/** The allowlist must never admit inherited object properties as MIME types. */
function contentTypeForExtension(ext: string | undefined): string | undefined {
  if (ext === undefined || !Object.hasOwn(types, ext)) return undefined;
  const value = types[ext];
  return typeof value === 'string' ? value : undefined;
}

export function assetContentType(path: string): string | undefined {
  return contentTypeForExtension(assetExtension(path));
}
export async function parseArtifactManifest(
  files: Map<string, Uint8Array>,
): Promise<ParsedArtifact> {
  if (!(files instanceof Map) || files.size < 1 || files.size > 500)
    throw new Error('Invalid artifact manifest');
  const result: ParsedArtifact = { modules: [], assets: [] };
  let total = 0;
  for (const [name, input] of files) {
    const match = /^(modules|assets)\/([A-Za-z0-9_./-]{1,240})$/.exec(name);
    if (
      !match ||
      match[2].split('/').some((part) => !part || part === '.' || part === '..') ||
      !(input instanceof Uint8Array)
    )
      throw new Error('Invalid artifact path');
    const ext = assetExtension(match[2]);
    const contentType = contentTypeForExtension(ext);
    if (!contentType || (match[1] === 'modules' && !['js', 'mjs', 'wasm'].includes(ext ?? '')))
      throw new Error('Invalid artifact type');
    total += input.byteLength;
    if (input.byteLength > 5 * 1024 * 1024 || total > 50 * 1024 * 1024)
      throw new Error('Artifact too large');
    // The extractor owns this buffer; consumers treat it as immutable.
    const bytes = input;
    const hash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>),
    );
    const sha256 = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
    result[match[1] === 'modules' ? 'modules' : 'assets'].push({
      path: match[2],
      bytes,
      sha256,
      contentType,
    });
  }
  return result;
}
