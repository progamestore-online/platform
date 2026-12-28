import { renderScaffold, scaffoldFiles, type Template } from './scaffold.js';

/** Render the fixed set of template files into the first game commit. */
export function renderCreationFiles(
  source: Record<string, string>,
  id: string,
  name: string,
  template: Template,
): Record<string, string | null> {
  const required = [
    'package.json',
    'web/package.json',
    'web/index.html',
    'web/src/App.tsx',
    'CLAUDE.md',
    'LICENSE',
  ];
  for (const path of required)
    if (typeof source[path] !== 'string') throw new Error(`Missing template file: ${path}`);
  const root = JSON.parse(source['package.json'].replaceAll('APPNAME', id));
  root.devDependencies = { ...root.devDependencies, wrangler: '4.94.0' };
  const web = JSON.parse(source['web/package.json'].replaceAll('APPNAME', id));
  web.scripts.test = 'vitest run --passWithNoTests';
  const escaped = name
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('{', '&#123;')
    .replaceAll('}', '&#125;');
  const app = source['web/src/App.tsx']
    .replaceAll("'APPNAME'", JSON.stringify(id))
    .replaceAll('APPNAME', escaped);
  const files: Record<string, string | null> = {
    'package.json': `${JSON.stringify(root, null, 2)}\n`,
    'web/package.json': `${JSON.stringify(web, null, 2)}\n`,
    'web/index.html': source['web/index.html'].replaceAll('APPNAME', escaped),
    'web/src/App.tsx': app,
    'CLAUDE.md': source['CLAUDE.md']
      .replaceAll('APPNAME.progamestore.online', `${id}.progamestore.online`)
      .replaceAll('APPNAME', name),
    LICENSE: source.LICENSE.replaceAll('APPNAME', name),
    '.github/workflows/ci.yml': null,
  };
  for (const [path, content] of Object.entries(scaffoldFiles))
    files[path] = renderScaffold(content, id, template);
  return files;
}
