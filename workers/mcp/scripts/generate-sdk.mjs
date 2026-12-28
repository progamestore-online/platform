import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';

const source = new URL('../../../packages/games-sdk/src/', import.meta.url);
const dist = new URL('../../../packages/games-sdk/dist/', import.meta.url);
const hash = createHash('sha256');
for (const name of (await readdir(source)).sort()) {
  hash.update(name);
  hash.update(await readFile(new URL(name, source)));
}
const declarations = (await readdir(dist)).filter((name) => name.endsWith('.d.ts')).sort();
const reference = (
  await Promise.all(
    declarations.map(
      async (name) =>
        `### ${name}\n\`\`\`ts\n${(await readFile(new URL(name, dist), 'utf8')).split('//# sourceMappingURL')[0].trim()}\n\`\`\``,
    ),
  )
).join('\n\n');
await writeFile(
  new URL('../src/tools/sdk-generated.ts', import.meta.url),
  `// Generated from packages/games-sdk declarations; do not edit by hand.\nexport const sdkSourceHash = ${JSON.stringify(hash.digest('hex'))};\nexport const sdkReference = ${JSON.stringify(reference)};\n`,
);
