import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.')&&s.endsWith('.js')&&c.parentURL?.includes('/src/')?n(s.slice(0,-3)+'.ts',c):n(s,c)}`)}`,
);
const {
  renderStaticBuildWorkflow,
  renderStaticCreationDraft,
  renderStaticReleaseCaller,
  renderStaticReusablePublisherDraft,
  staticBuildName,
  staticBuildJobName,
  staticPackageScript,
  staticRawExtractScript,
  staticRawDownloadScript,
  staticSmokeScript,
  staticPublisherWorkflowPath,
} = await import('../src/static-build-scaffold.ts');
const {
  staticBuildSteps,
  staticPackageSteps,
  staticPackageJobName,
  staticBuildWorkflowPath,
  staticReleaseWorkflowPath,
  staticReleaseAudience,
} = await import('../src/static-artifact-admission.ts');
const game = 'synthetic-static',
  sha = 'a'.repeat(40),
  pin = 'b'.repeat(40),
  base = `/_pgs/r/${sha}/`;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pythonAvailable =
  spawnSync('python3', ['-I', '-c', 'import sys'], { stdio: 'ignore' }).status === 0;
const requiresPython = { skip: pythonAvailable ? false : 'python3 is unavailable' };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'pgs-static-draft-'));
  const files = renderStaticCreationDraft(game, 'Synthetic <Game>', pin);
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return {
    root,
    files,
    dist: join(root, 'web/dist'),
    bundle: join(root, 'bundle'),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
function build(f) {
  const r = spawnSync(process.execPath, ['scripts/build.mjs'], {
    cwd: f.root,
    env: { ...process.env, PGS_STATIC_BASE: base },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
}
function rawZip(f, mode = 'normal') {
  const archive = join(f.root, 'raw.zip'),
    meta = join(f.root, 'raw.json'),
    out = join(f.root, 'raw');
  const result = spawnSync('python3', ['-I', '-', f.dist, archive, mode], {
    encoding: 'utf8',
    input: `import pathlib,sys,zipfile
src,archive=map(pathlib.Path,sys.argv[1:3])
with zipfile.ZipFile(archive,'w',zipfile.ZIP_DEFLATED) as z:
 for p in sorted(src.rglob('*')):
  if p.is_file(): z.write(p,p.relative_to(src).as_posix())
 if sys.argv[3]=='traversal': z.writestr('../outside.txt','bad')
 if sys.argv[3]=='module': z.writestr('modules/worker.js','bad')
`,
  });
  assert.equal(result.status, 0, result.stderr);
  const bytes = readFileSync(archive);
  const raw = { id: 43, digest: `sha256:${digest(bytes)}`, size: bytes.byteLength };
  writeFileSync(meta, JSON.stringify(raw));
  return { archive, meta, out, raw };
}
function extractRaw(raw) {
  return spawnSync('python3', ['-I', '-', raw.archive, raw.meta, raw.out], {
    input: staticRawExtractScript,
    encoding: 'utf8',
  });
}
function packageIt(f, raw = rawZip(f), src = f.dist) {
  return spawnSync('python3', ['-I', '-', src, f.bundle, sha, raw.meta], {
    cwd: f.root,
    input: staticPackageScript,
    encoding: 'utf8',
  });
}
async function modify(f, name, fn) {
  const path = join(f.dist, name);
  await writeFile(path, fn(await readFile(path, 'utf8')));
}

test('reviewed static workflow names/pins and release OIDC draft separate from stateful profile; no provider deployment code', () => {
  const build = renderStaticBuildWorkflow(game),
    caller = renderStaticReleaseCaller(pin),
    release = renderStaticReusablePublisherDraft();
  assert.ok(build.includes(`name: ${staticBuildName}`));
  assert.ok(build.includes(`    name: ${staticBuildJobName}`));
  for (const step of [...staticBuildSteps, ...staticPackageSteps])
    assert.ok(build.includes(`- name: ${step}`));
  const [gameJob, packageJob] = build.split('  package:');
  assert.ok(gameJob.includes('Upload raw static assets'));
  assert.ok(packageJob.includes(staticPackageJobName));
  assert.ok(packageJob.includes('needs: build') && packageJob.includes('actions: read'));
  assert.doesNotMatch(packageJob, /checkout|pnpm build|pnpm test/);
  assert.ok(packageJob.includes('/usr/bin/python3 -I'));
  assert.ok(staticRawDownloadScript.includes('hashlib.sha256(data).hexdigest()'));
  assert.ok(staticRawDownloadScript.includes("a['workflow_run']"));
  assert.match(build, /persist-credentials: false/);
  assert.match(build, /name: pgs-synthetic-static-static/);
  assert.match(build, /PGS_STATIC_BASE="\/_pgs\/r\/\$GITHUB_SHA\//);
  assert.doesNotMatch(build, /wrangler|id-token: write|secrets\./i);
  assert.ok(caller.includes(`workflows: ["${staticBuildName}"]`));
  assert.ok(caller.includes(`${staticPublisherWorkflowPath}@${pin}`));
  assert.doesNotMatch(caller, /secrets: inherit|checkout/);
  assert.ok(release.includes(encodeURIComponent(staticReleaseAudience)));
  assert.match(release, /artifactDigest/);
  assert.match(release, /static-release\/status/);
  assert.match(release, /matching_receipt/);
  assert.match(release, /::add-mask::/);
  assert.doesNotMatch(release, /checkout|wrangler|CF_API|CLOUDFLARE_API|secrets\./i);
  assert.throws(() => renderStaticBuildWorkflow('influenca'));
  assert.throws(() => renderStaticReleaseCaller('main'));
  assert.throws(() => renderStaticCreationDraft('meme-garden', 'bad', pin));
});

test(
  'dependency-free starter builds and tests executable generation-scoped resources; audited packaging real proof bytes and no modules',
  requiresPython,
  async () => {
    const f = await fixture();
    try {
      assert.ok(f.files[staticBuildWorkflowPath]);
      assert.ok(f.files[staticReleaseWorkflowPath]);
      assert.ok(!Object.keys(f.files).some((path) => /wrangler|worker\.ts|modules\//i.test(path)));
      const bad = spawnSync(process.execPath, ['scripts/build.mjs'], {
        cwd: f.root,
        env: { ...process.env, PGS_STATIC_BASE: '/' },
        encoding: 'utf8',
      });
      assert.notEqual(bad.status, 0);
      build(f);
      const tests = spawnSync(process.execPath, ['--test'], {
        cwd: f.root,
        env: { ...process.env, PGS_STATIC_BASE: base },
        encoding: 'utf8',
      });
      assert.equal(tests.status, 0, tests.stderr);
      const raw = rawZip(f);
      const extracted = extractRaw(raw);
      assert.equal(extracted.status, 0, extracted.stderr);
      const pack = packageIt(f, raw, raw.out);
      assert.equal(pack.status, 0, pack.stderr);
      const html = await readFile(join(f.bundle, 'assets/index.html'), 'utf8');
      assert.ok(html.includes('Synthetic &lt;Game&gt;') && html.includes(`${base}app.js`));
      const proof = JSON.parse(
        await readFile(join(f.bundle, 'assets/pgs-release-proof.json'), 'utf8'),
      );
      assert.equal(proof.profile, 'pgs-static-v1');
      assert.equal(proof.source_sha, sha);
      assert.equal(proof.revision_base, base);
      assert.equal(proof.raw_artifact_id, raw.raw.id);
      assert.equal(proof.raw_artifact_digest, raw.raw.digest);
      assert.ok(
        !Object.keys(proof.sha256).some(
          (path) => !path.startsWith('assets/') || path.includes('modules/'),
        ),
      );
      for (const [path, hash] of Object.entries(proof.sha256))
        assert.equal(digest(await readFile(join(f.bundle, path))), hash);
      assert.equal(await readFile(join(f.bundle, 'assets/pgs-build-id.txt'), 'utf8'), `${sha}\n`);
    } finally {
      await f.cleanup();
    }
  },
);

test(
  'audited packaging refuses stale/unpinned/external or duplicate attrs, unsafe PWA, SW registration, modules, links, proof injection',
  requiresPython,
  async () => {
    const cases = [
      (f) => modify(f, 'index.html', (s) => s.replace(`${base}app.js`, '/app.js')),
      (f) =>
        modify(f, 'index.html', (s) =>
          s.replace(`${base}style.css`, 'https://example.invalid/style.css'),
        ),
      (f) => modify(f, 'index.html', (s) => s.replace(`${base}app.js`, `/_pgs/r/${pin}/app.js`)),
      (f) =>
        modify(f, 'index.html', (s) =>
          s.replace('<script type="module"', '<script src="/app.js" type="module"'),
        ),
      (f) => modify(f, 'style.css', (s) => `${s}\n@import "/style.css";`),
      (f) => modify(f, 'style.css', (s) => `${s}\nmain{background:url(/icon.svg)}`),
      (f) =>
        modify(f, 'manifest.webmanifest', (s) =>
          JSON.stringify({ ...JSON.parse(s), scope: '/wrong' }),
        ),
      (f) =>
        modify(f, 'manifest.webmanifest', (s) =>
          JSON.stringify({ ...JSON.parse(s), icons: [{ src: '/icon.svg' }] }),
        ),
      (f) => modify(f, 'app.js', (s) => `${s}\nnavigator.serviceWorker.register("/sw.js");`),
      async (f) => {
        await mkdir(join(f.dist, 'modules'));
        await writeFile(join(f.dist, 'modules/worker.js'), 'export default {};');
      },
      (f) => symlink(join(f.dist, 'app.js'), join(f.dist, 'alias.js')),
      (f) => writeFile(join(f.dist, 'pgs-release-proof.json'), '{}'),
    ];
    for (const mutate of cases) {
      const f = await fixture();
      try {
        build(f);
        await mutate(f);
        const result = packageIt(f);
        assert.notEqual(result.status, 0, 'invalid static packaging accepted');
      } finally {
        await f.cleanup();
      }
    }
  },
);

test(
  'version-pinned startup smoke observes actual local HTTP path and fails unpinned generation access',
  requiresPython,
  async () => {
    const f = await fixture();
    try {
      build(f);
      assert.equal(packageIt(f).status, 0);
      // Fake Chrome only for portable CI: the audited smoke script really
      // starts its isolated server. Drive only synthetic local HTTP requests.
      const bin = join(f.root, 'bin');
      await mkdir(bin);
      const fake = join(bin, 'google-chrome');
      const script = `#!/usr/bin/env python3
import os,sys,urllib.request
url=sys.argv[-1]
html=urllib.request.urlopen(url).read().decode()
try:
 urllib.request.urlopen(url+os.environ['TEST_SMOKE_PATH'])
except Exception: pass
print(html)
`;
      await writeFile(fake, script, { mode: 0o700 });
      const smoke = (path) =>
        spawnSync('python3', ['-', join(f.bundle, 'assets'), sha], {
          input: staticSmokeScript,
          cwd: f.root,
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_SMOKE_PATH: path },
          encoding: 'utf8',
        });
      const good = smoke(`${base.slice(1)}app.js`);
      assert.equal(good.status, 0, good.stderr);
      const bad = smoke('app.js');
      assert.notEqual(bad.status, 0);
    } finally {
      await f.cleanup();
    }
  },
);

test(
  'isolated raw ZIP extraction verifies actual digest and rejects hidden arbitrary paths/modules before packaging',
  requiresPython,
  async () => {
    for (const mode of ['traversal', 'module', 'tamper']) {
      const f = await fixture();
      try {
        build(f);
        const raw = rawZip(f, mode);
        if (mode === 'tamper')
          writeFileSync(
            raw.meta,
            JSON.stringify({ ...raw.raw, digest: `sha256:${'0'.repeat(64)}` }),
          );
        assert.notEqual(extractRaw(raw).status, 0);
      } finally {
        await f.cleanup();
      }
    }
    // Trusted embedded downloader must at least parse as Python; network/provider
    // never used by tests; phase3 independently verifies actual synthetic raw bytes.
    const parsed = spawnSync(
      'python3',
      ['-I', '-c', 'import ast,sys;ast.parse(sys.stdin.read())'],
      {
        input: staticRawDownloadScript,
        encoding: 'utf8',
      },
    );
    assert.equal(parsed.status, 0, parsed.stderr);
  },
);
