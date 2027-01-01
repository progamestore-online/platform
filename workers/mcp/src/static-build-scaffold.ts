// Dormant source renderers only. No workflows are installed, no creation path
// imports this module, and no secrets, cloud resources or routes are provisioned.
import {
  staticBuildSteps,
  staticBuildWorkflowPath,
  staticPackageJobName,
  staticPackageSteps,
  staticReleaseAudience,
  staticReleaseWorkflowPath,
} from './static-artifact-admission.js';
import { staticGameSlug } from './static-host-contract.js';

export const staticBuildName = 'PGS Static Game Build';
export const staticBuildJobName = 'Build static game';
export const staticPublisherWorkflowPath = '.github/workflows/pgs-static-publisher.yml';
function checkedGame(id: string): string {
  if (staticGameSlug(`${id}.progamestore.online`) !== id) throw new Error('Invalid static game');
  return id;
}
function checkedSha(pin: string): string {
  if (!/^[a-f0-9]{40}$/.test(pin)) throw new Error('Invalid static workflow pin');
  return pin;
}

// Embedded in the audited workflow blob rather than game-editable package
// scripts. The script consumes ONLY web/dist; it does not bundle Worker files.
// Its local URL checks are intentionally conservative, not a proof of all
// possible dynamic browser behavior. The smoke test and host enforce actual
// requests, and each game must exercise its interactive asset paths in tests.
export const staticPackageScript = String.raw`import hashlib, html.parser, json, pathlib, re, shutil, sys, tempfile, urllib.parse, zipfile
src, out = map(pathlib.Path, sys.argv[1:3])
sha = sys.argv[3]
raw = json.loads(pathlib.Path(sys.argv[4]).read_text())
assert type(raw["id"]) is int and raw["id"]>0 and re.fullmatch(r"sha256:[a-f0-9]{64}",raw["digest"])
assert re.fullmatch(r'[a-f0-9]{40}', sha)
base = '/_pgs/r/' + sha + '/'
assert src.is_dir() and not src.is_symlink() and not out.exists()
allowed = {'js','mjs','wasm','html','css','json','webmanifest','txt','svg','webp','png','jpg','jpeg','gif','ico','avif','woff','woff2','ttf','otf','glb'}
files = {}
for p in sorted(src.rglob('*')):
    assert not p.is_symlink()
    if p.is_dir(): continue
    assert p.is_file()
    name = p.relative_to(src).as_posix()
    assert len(name) <= 240 and all(re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*', x) for x in name.split('/'))
    assert name.split('/')[0].lower() not in {'api','_pgs','modules'}
    assert p.suffix[1:].lower() in allowed
    assert name not in {'pgs-build-id.txt','pgs-release-proof.json'}
    assert p.stat().st_size <= 5*1024*1024
    files[name] = p
assert 'index.html' in files and files['index.html'].stat().st_size > 0
assert len(files)+2 <= 500 and sum(p.stat().st_size for p in files.values()) <= 12*1024*1024
# Resolve a local runtime asset within this exact revision, never another
# generation or the stable root. Relative CSS and module-owned URLs resolve
# relative to the already-generation-pinned asset that owns them.
def asset(value, parent=''):
    assert isinstance(value,str) and value and value == value.strip()
    if value.startswith('data:') or value.startswith('#'): return
    u = urllib.parse.urlsplit(value)
    assert not u.scheme and not u.netloc and not u.query and not u.fragment
    assert '%' not in u.path and chr(92) not in u.path
    if u.path.startswith('/'):
        assert u.path.startswith(base)
        target = u.path[len(base):]
    else:
        assert parent, 'stable HTML asset must be generation-pinned'
        target = urllib.parse.urljoin(parent, u.path)
    assert target in files
class HTML(html.parser.HTMLParser):
    def handle_starttag(self, tag, attrs):
        assert len(attrs) == len(dict(attrs)), 'duplicate HTML attribute'
        attrs = dict(attrs)
        assert tag not in {'base','iframe','object','embed','form'}
        assert not any(k.startswith('on') for k in attrs)
        if tag == 'script': assert attrs.get('src','').startswith(base)
        if tag == 'meta': assert attrs.get('http-equiv','').lower() != 'refresh'
        for name in ('src','poster'):
            if name in attrs: asset(attrs[name])
        if tag == 'link' and 'href' in attrs:
            assert attrs['href'].startswith(base)
            asset(attrs['href'])
        if 'srcset' in attrs:
            # This profile does not allow complex srcset/data syntax.
            for candidate in attrs['srcset'].split(','): asset(candidate.strip().split()[0])
        # No inline CSS URL fetch or inline style element: use pinned CSS.
        assert tag != 'style' and 'style' not in attrs
html_text = files['index.html'].read_text('utf-8')
assert base in html_text
HTML().feed(html_text)
for name,p in files.items():
    if p.suffix.lower() == '.html':
        assert name == 'index.html', 'single reviewed shell only'
    if p.suffix.lower() == '.css':
        css = p.read_text('utf-8')
        for m in re.finditer(r'url\(\s*([\x22\x27]?)(.*?)\1\s*\)', css, re.I):
            asset(m.group(2), name)
        # Imports must use url(...); quoted bare imports are not accepted.
        assert not re.search(r'@import\s*[\x22\x27]', css, re.I)
    if p.suffix.lower() == '.webmanifest':
        m = json.loads(p.read_text('utf-8'))
        # Stable PWA navigation is intentional; its icons and manifest are
        # generation assets. No root-scoped service worker is supplied.
        assert m.get('id') == '/' and m.get('start_url') == '/' and m.get('scope') == '/'
        assert not any(k in m for k in ('serviceworker','share_target','related_applications','protocol_handlers','file_handlers'))
        for icon in m.get('icons',[]):
            assert icon['src'].startswith(base)
            asset(icon['src'])
        for shot in m.get('screenshots',[]):
            assert shot['src'].startswith(base)
            asset(shot['src'])
        assert not m.get('shortcuts')
    if p.suffix.lower() in {'.js','.mjs'}:
        js = p.read_text('utf-8')
        # Initial profile provides no offline/service worker registration.
        # Browser still enforces generation-only scope on any script.
        assert not re.search(r'\bserviceWorker\s*\.\s*register\s*\(', js)
assets = out / 'assets'
assets.mkdir(parents=True)
for name,p in files.items():
    dest = assets / name
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(p,dest)
(assets/'pgs-build-id.txt').write_text(sha+'\n',encoding='utf-8')
hashes = {'assets/'+p.relative_to(assets).as_posix():hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(assets.rglob('*')) if p.is_file()}
proof = {'profile':'pgs-static-v1','source_sha':sha,'revision_base':base,'raw_artifact_id':raw['id'],'raw_artifact_digest':raw['digest'],'sha256':hashes}
(assets/'pgs-release-proof.json').write_text(json.dumps(proof,sort_keys=True,separators=(',',':'))+'\n',encoding='utf-8')
paths = sorted(p for p in assets.rglob('*') if p.is_file())
assert len(paths)<=500 and sum(p.stat().st_size for p in paths)<=12*1024*1024
assert (assets/'pgs-release-proof.json').stat().st_size <= 256*1024
with tempfile.TemporaryFile() as f:
    with zipfile.ZipFile(f,'w',zipfile.ZIP_DEFLATED,compresslevel=6) as z:
        for p in paths: z.write(p,p.relative_to(out).as_posix())
    assert f.tell()<=4*1024*1024
print('Reviewed static asset bundle')`;

// Runs on the separate package runner with only the ephemeral repository
// Actions read token. No checkout or execution of any game code. The raw ZIP
// download is tied to authenticated run/repo/source/name/ID/digest metadata,
// and the App token is never sent to artifact storage.
export const staticRawDownloadScript = String.raw`import hashlib, json, os, pathlib, re, urllib.error, urllib.parse, urllib.request
root=pathlib.Path(os.environ['RUNNER_TEMP'])
repo=os.environ['GITHUB_REPOSITORY'];rid=int(os.environ['GITHUB_RUN_ID']);sha=os.environ['GITHUB_SHA']
assert re.fullmatch(r'progamestore-online/[a-z][a-z0-9-]{0,46}[a-z0-9]',repo)
assert re.fullmatch(r'[a-f0-9]{40}',sha) and rid>0
assert os.environ['GITHUB_EVENT_NAME']=='push' and os.environ['GITHUB_REF']=='refs/heads/main'
game=repo.split('/')[1]
class RejectRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args): raise RuntimeError('Unexpected redirect')
# Catch a single deliberate GitHub artifact redirect without following it.
class HoldRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,req,fp,code,msg,headers,newurl): return None
headers={'Authorization':'Bearer '+os.environ['GH_TOKEN'],'Accept':'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'pgs-static-package'}
api='https://api.github.com/repos/'+repo
def get(path):
    with urllib.request.build_opener(RejectRedirect()).open(urllib.request.Request(api+path,headers=headers),timeout=20) as res:
        return json.load(res)
event=json.loads(pathlib.Path(os.environ['GITHUB_EVENT_PATH']).read_text())
repoid=event['repository']['id']
listing=get(f'/actions/runs/{rid}/artifacts?per_page=100')
assert len(listing['artifacts'])==listing['total_count']<=100
matches=[a for a in listing['artifacts'] if a['name']==f'pgs-{game}-raw-static']
assert len(matches)==1
a=matches[0]; provenance=a['workflow_run']
assert a['expired'] is False and 0<a['size_in_bytes']<=4*1024*1024
assert type(a['id']) is int and a['id']>0 and re.fullmatch(r'sha256:[a-f0-9]{64}',a['digest'])
assert provenance['id']==rid and provenance['repository_id']==repoid and provenance['head_repository_id']==repoid
assert provenance['head_sha']==sha and provenance['head_branch']=='main'
try:
    urllib.request.build_opener(HoldRedirect()).open(urllib.request.Request(api+f"/actions/artifacts/{a['id']}/zip",headers=headers),timeout=20)
    raise RuntimeError('Expected artifact storage redirect')
except urllib.error.HTTPError as e:
    assert e.code==302
    location=e.headers['Location']; e.close()
u=urllib.parse.urlsplit(location)
assert u.scheme=='https' and not u.username and not u.password and not u.port
host=u.hostname or ''
assert host=='objects.githubusercontent.com' or host.endswith('.actions.githubusercontent.com') or re.fullmatch(r'productionresultssa[0-9]{1,3}\.blob\.core\.windows\.net',host)
try:
    with urllib.request.build_opener(RejectRedirect()).open(urllib.request.Request(location),timeout=30) as res:
        data=res.read(4*1024*1024+1)
except Exception:
    raise RuntimeError('Raw artifact storage read failed') from None
assert len(data)==a['size_in_bytes'] and 'sha256:'+hashlib.sha256(data).hexdigest()==a['digest']
(root/'pgs-static-raw.zip').write_bytes(data)
(root/'pgs-static-raw.json').write_text(json.dumps({'id':a['id'],'digest':a['digest'],'size':len(data)}))
`;

// Raw download archive is not extracted via a general-purpose shell unzip.
// Refuse path traversal, duplicate/symlink/encrypted entries and size bombs;
// never execute archive code or read file contents except bounded validation.
export const staticRawExtractScript = `import hashlib, json, pathlib, re, stat, sys, zipfile
archive, metadata, out=map(pathlib.Path,sys.argv[1:4])
m=json.loads(metadata.read_text())
assert archive.stat().st_size==m['size'] and 0<m['size']<=4*1024*1024
assert 'sha256:'+hashlib.sha256(archive.read_bytes()).hexdigest()==m['digest']
assert not out.exists()
out.mkdir(parents=True)
with zipfile.ZipFile(archive) as z:
    entries=z.infolist()
    assert 1<=len(entries)<=498 and sum(x.file_size for x in entries)<=12*1024*1024
    seen=set()
    for info in entries:
        name=info.filename
        assert len(name)<=240 and all(re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*',x) for x in name.split('/'))
        assert name.split('/')[0].lower() not in {'api','_pgs','modules'}
        assert name not in {'pgs-build-id.txt','pgs-release-proof.json'} and name not in seen
        assert not info.is_dir() and not stat.S_ISLNK(info.external_attr>>16) and not info.flag_bits&1
        assert 0<=info.file_size<=5*1024*1024
        seen.add(name)
        dest=out/name;dest.parent.mkdir(parents=True,exist_ok=True)
        with z.open(info) as f:
            data=f.read(info.file_size+1)
            assert len(data)==info.file_size
        dest.write_bytes(data)
`;

// Local browser startup smoke of the exact compiled files, served under the
// same stable-root/versioned-path restrictions as static-host. It is not a
// substitute for game-specific interaction tests or later real-host readback.
export const staticSmokeScript = `import http.server, pathlib, subprocess, sys, threading
root = pathlib.Path(sys.argv[1])
sha = sys.argv[2]
base = '/_pgs/r/'+sha+'/'
bad, hits = [], []
csp = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; manifest-src 'self'"
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path=self.path
        name='index.html' if path=='/' else path[len(base):] if path.startswith(base) else ''
        if not name or '/' in name and any(x in {'','.','..'} for x in name.split('/')) or not (root/name).is_file():
            bad.append(path); self.send_error(404); return
        file=root/name
        hits.append(path)
        typ={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.png':'image/png','.txt':'text/plain'}.get(file.suffix,'application/octet-stream')
        self.send_response(200);self.send_header('Content-Type',typ);self.send_header('Content-Security-Policy',csp);self.send_header('X-Content-Type-Options','nosniff');self.end_headers()
        self.wfile.write(file.read_bytes())
    def log_message(self,*args): pass
server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler)
thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
try:
    import tempfile
    with tempfile.TemporaryDirectory() as profile:
        result=subprocess.run(['google-chrome','--headless','--disable-gpu','--disable-background-networking','--disable-sync','--no-first-run','--no-default-browser-check','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--user-data-dir='+profile,'--virtual-time-budget=2000','--dump-dom',f'http://127.0.0.1:{server.server_port}/'],capture_output=True,text=True,timeout=45)
    assert result.returncode==0 and '<html' in result.stdout
    assert '/' in hits and any(p.startswith(base) for p in hits)
    assert not bad, 'Unpinned or missing startup asset'
finally:
    server.shutdown();server.server_close()
print('Version-pinned startup smoke passed')`;

function inline(script: string, spaces: number): string {
  return script
    .split('\n')
    .map((line) => ' '.repeat(spaces) + line)
    .join('\n');
}

export function renderStaticBuildWorkflow(gameId: string): string {
  checkedGame(gameId);
  return `${[
    `name: ${staticBuildName}`,
    'on:',
    '  push:',
    '    branches: [main]',
    'permissions:',
    '  contents: read',
    'concurrency:',
    `  group: pgs-static-build-\${{ github.ref }}`,
    '  cancel-in-progress: true',
    'jobs:',
    '  build:',
    `    name: ${staticBuildJobName}`,
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    steps:',
    '      - name: Checkout exact source',
    '        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
    '        with:',
    '          persist-credentials: false',
    '      - name: Set up pinned pnpm',
    '        uses: pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1',
    '        with:',
    '          version: 10.30.3',
    '      - name: Set up Node',
    '        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
    '        with:',
    '          node-version: 22',
    '      - name: Install frozen dependencies',
    '        run: pnpm install --frozen-lockfile --config.minimumReleaseAge=1440',
    `      - name: ${staticBuildSteps[0]}`,
    '        shell: bash',
    '        run: |',
    '          set -euo pipefail',
    '          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
    '          PGS_STATIC_BASE="/_pgs/r/$GITHUB_SHA/" pnpm build',
    `      - name: ${staticBuildSteps[1]}`,
    '        run: PGS_STATIC_BASE="/_pgs/r/$GITHUB_SHA/" pnpm test',
    `      - name: ${staticBuildSteps[2]}`,
    '        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02',
    '        with:',
    `          name: pgs-${gameId}-raw-static`,
    '          path: web/dist/',
    '          if-no-files-found: error',
    '          compression-level: 6',
    '          retention-days: 1',
    '  package:',
    `    name: ${staticPackageJobName}`,
    '    needs: build',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    permissions:',
    '      actions: read',
    '    steps:',
    `      - name: ${staticPackageSteps[0]}`,
    '        env:',
    `          GH_TOKEN: \${{ github.token }}`,
    '        shell: bash',
    '        run: |',
    '          set -euo pipefail',
    "          /usr/bin/python3 -I - <<'PYTHON'",
    inline(staticRawDownloadScript, 10),
    '          PYTHON',
    '          /usr/bin/python3 -I - "$RUNNER_TEMP/pgs-static-raw.zip" "$RUNNER_TEMP/pgs-static-raw.json" "$RUNNER_TEMP/pgs-static-raw" <<\'PYTHON\'',
    inline(staticRawExtractScript, 10),
    '          PYTHON',
    `      - name: ${staticPackageSteps[1]}`,
    '        shell: bash',
    '        run: |',
    '          set -euo pipefail',
    '          /usr/bin/python3 -I - "$RUNNER_TEMP/pgs-static-raw" "$RUNNER_TEMP/pgs-static-bundle" "$GITHUB_SHA" "$RUNNER_TEMP/pgs-static-raw.json" <<\'PYTHON\'',
    inline(staticPackageScript, 10),
    '          PYTHON',
    '          /usr/bin/python3 -I - "$RUNNER_TEMP/pgs-static-bundle/assets" "$GITHUB_SHA" <<\'PYTHON\'',
    inline(staticSmokeScript, 10),
    '          PYTHON',
    `      - name: ${staticPackageSteps[2]}`,
    '        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02',
    '        with:',
    `          name: pgs-${gameId}-static`,
    `          path: \${{ runner.temp }}/pgs-static-bundle/`,
    '          if-no-files-found: error',
    '          compression-level: 6',
    '          retention-days: 3',
  ].join('\n')}\n`;
}

// Workflow caller is absent from creation integration until operator-reviewed
// SHA and exact registry admission exist. Never use a branch-based reusable pin.
export function renderStaticReleaseCaller(publisherPin: string): string {
  checkedSha(publisherPin);
  return `${[
    'name: PGS Static Release',
    'on:',
    '  workflow_run:',
    `    workflows: ["${staticBuildName}"]`,
    '    types: [completed]',
    '    branches: [main]',
    'permissions:',
    '  actions: read',
    '  id-token: write',
    'jobs:',
    '  publish:',
    `    if: \${{ github.event.workflow_run.conclusion == 'success' }}`,
    `    uses: progamestore-online/platform/${staticPublisherWorkflowPath}@${publisherPin}`,
  ].join('\n')}\n`;
}

const releaseResolve = `import json, os, pathlib, re, urllib.request
class RejectRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args): raise RuntimeError('Unexpected redirect')
event=json.loads(pathlib.Path(os.environ['GITHUB_EVENT_PATH']).read_text())
repo=os.environ['GITHUB_REPOSITORY']
assert re.fullmatch(r'progamestore-online/[a-z][a-z0-9-]{0,46}[a-z0-9]',repo)
game=repo.split('/')[1]
run=event['workflow_run']
assert os.environ['GITHUB_EVENT_NAME']=='workflow_run'
assert run['status']=='completed' and run['conclusion']=='success' and run['event']=='push'
assert run['head_branch']=='main' and run['head_repository']['id']==event['repository']['id']
assert run['path']=='.github/workflows/pgs-static-build.yml'
source=run['head_sha']; rid=run['id']
assert re.fullmatch(r'[a-f0-9]{40}',source) and type(rid) is int and rid>0 and rid!=int(os.environ['GITHUB_RUN_ID'])
req=urllib.request.Request(f'https://api.github.com/repos/{repo}/actions/runs/{rid}/artifacts?per_page=100',headers={'Authorization':'Bearer '+os.environ['GH_TOKEN'],'Accept':'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'pgs-static-release'})
with urllib.request.build_opener(RejectRedirect()).open(req,timeout=20) as res: listing=json.load(res)
assert len(listing['artifacts'])==listing['total_count']<=100
matches=[a for a in listing['artifacts'] if a['name']==f'pgs-{game}-static']
assert len(matches)==1
a=matches[0]; provenance=a['workflow_run']
assert a['expired'] is False and 0<a['size_in_bytes']<=4*1024*1024
assert type(a['id']) is int and a['id']>0 and re.fullmatch(r'sha256:[a-f0-9]{64}',a['digest'])
assert provenance['id']==rid and provenance['repository_id']==event['repository']['id'] and provenance['head_repository_id']==event['repository']['id']
assert provenance['head_sha']==source and provenance['head_branch']=='main'
pathlib.Path(os.environ['RUNNER_TEMP'],'pgs-static-request.json').write_text(json.dumps({'gameId':game,'sourceSha':source,'buildRunId':rid,'artifactId':a['id'],'artifactDigest':a['digest']}))`;

// Deliberately rendered as draft text ONLY. Fixed future endpoint; never
// execute this workflow until durable admission/receipt and provider gates
// are complete. No checkout, game code, repository/cloud deployment secrets.
export function renderStaticReusablePublisherDraft(): string {
  return `${[
    'name: PGS trusted static release',
    'on:',
    '  workflow_call:',
    'permissions:',
    '  actions: read',
    '  id-token: write',
    'jobs:',
    '  publish:',
    '    name: Request trusted static publication',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    steps:',
    '      - name: Resolve exact reviewed static artifact',
    '        env:',
    `          GH_TOKEN: \${{ github.token }}`,
    '        shell: bash',
    '        run: |',
    '          set -euo pipefail',
    "          python3 - <<'PYTHON'",
    inline(releaseResolve, 10),
    '          PYTHON',
    '      - name: Request fenced static release',
    '        shell: bash',
    '        run: |',
    '          set -euo pipefail',
    `          token=$(curl --fail --silent --show-error --max-time 30 -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=${encodeURIComponent(staticReleaseAudience)}" | jq -er '.value')`,
    '          printf \'::add-mask::%s\\n\' "$token"',
    '          request="$RUNNER_TEMP/pgs-static-request.json"',
    '          status="$RUNNER_TEMP/pgs-static-status.json"',
    '          result="$RUNNER_TEMP/pgs-static-result.json"',
    '          trap \'unset token; rm -f "$status" "$result" "$request"\' EXIT',
    '          matching_receipt() {',
    '            jq -e --slurpfile req "$request" \'.status == "COMPLETED" and .receipt.schema == 1 and .receipt.hostingMode == "static-r2" and .receipt.source == "automatic" and .receipt.gameId == $req[0].gameId and .receipt.sourceSha == $req[0].sourceSha and .receipt.runId == $req[0].buildRunId and .receipt.artifactId == $req[0].artifactId and .receipt.artifactDigest == $req[0].artifactDigest and (.receipt.pointerSha256 | test("^[a-f0-9]{64}$")) and (.receipt.manifestSha256 | test("^[a-f0-9]{64}$")) and (.receipt.proofSha256 | test("^[a-f0-9]{64}$"))\' "$1" >/dev/null 2>&1',
    '          }',
    '          code=$(curl --silent --show-error --max-time 60 --output "$status" --write-out \'%{http_code}\' -H "Authorization: Bearer $token" -H "Content-Type: application/json" --data-binary "@$request" https://mcp.progamestore.online/static-release/status)',
    '          test "$code" = 200',
    '          if matching_receipt "$status"; then echo "Exact static receipt verified"; exit 0; fi',
    // Future status contract must explicitly bind the exact requested build.
    '          jq -e --slurpfile req "$request" \'(.status == "CREATED" or .status == "READY_FOR_UPDATE") and .gameId == $req[0].gameId and .sourceSha == $req[0].sourceSha and .buildRunId == $req[0].buildRunId and .artifactId == $req[0].artifactId and .artifactDigest == $req[0].artifactDigest\' "$status" >/dev/null 2>&1',
    '          code=$(curl --silent --show-error --max-time 300 --output "$result" --write-out \'%{http_code}\' -H "Authorization: Bearer $token" -H "Content-Type: application/json" --data-binary "@$request" https://mcp.progamestore.online/static-release)',
    '          test "$code" = 200',
    '          matching_receipt "$result"',
    '          echo "Exact static receipt verified"',
  ].join('\n')}\n`;
}

// Minimal no-dependency starter, not a game migration. The build receives
// the exact revision path and never emits Worker code or deployment config.
export function renderStaticCreationDraft(
  gameId: string,
  name: string,
  publisherPin: string,
): Record<string, string> {
  checkedGame(gameId);
  checkedSha(publisherPin);
  if (!name.trim() || name.length > 100) throw new Error('Invalid static name');
  const title = name
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  const base = '__PGS_BASE__';
  return {
    'package.json': `${JSON.stringify(
      {
        name: gameId,
        private: true,
        type: 'module',
        packageManager: 'pnpm@10.30.3',
        scripts: { build: 'node scripts/build.mjs', test: 'node --test' },
      },
      null,
      2,
    )}\n`,
    'pnpm-lock.yaml':
      "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n",
    '.gitignore': 'web/dist/\nnode_modules/\n',
    'web/src/index.html': `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="icon" href="${base}icon.svg"><link rel="manifest" href="${base}manifest.webmanifest"><link rel="stylesheet" href="${base}style.css"><script type="module" src="${base}app.js"></script></head><body><main><h1>${title}</h1><p id="status">Loading…</p></main></body></html>\n`,
    'web/src/app.js': "document.querySelector('#status').textContent = 'Ready';\n",
    'web/src/style.css':
      'body{font:system-ui;background:#faf7f5;color:#292423;display:grid;place-items:center;min-height:100vh;margin:0}main{text-align:center}\n',
    'web/src/icon.svg':
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="24" fill="#6b4e8a"/><circle cx="64" cy="64" r="32" fill="#fff"/></svg>\n',
    'web/src/manifest.webmanifest': `${JSON.stringify(
      {
        name,
        short_name: name,
        id: '/',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        icons: [{ src: `${base}icon.svg`, sizes: 'any', type: 'image/svg+xml' }],
      },
      null,
      2,
    )}\n`,
    'scripts/build.mjs': `import { readFile, writeFile, cp, rm, mkdir } from 'node:fs/promises';
const base=process.env.PGS_STATIC_BASE;
if(!/^\\/_pgs\\/r\\/[a-f0-9]{40}\\/$/.test(base??''))throw Error('Exact PGS_STATIC_BASE required');
await rm('web/dist',{recursive:true,force:true});await mkdir('web/dist',{recursive:true});
await cp('web/src','web/dist',{recursive:true});
for(const path of ['index.html','manifest.webmanifest']){
 const file='web/dist/'+path;
 await writeFile(file,(await readFile(file,'utf8')).replaceAll('__PGS_BASE__',base));
}
`,
    'test/static.test.mjs': `import assert from 'node:assert/strict';import { readFile } from 'node:fs/promises';import {test} from 'node:test';
test('built generation references are exact; manifest navigation stable',async()=>{
 const base=process.env.PGS_STATIC_BASE;
 assert.match(base,/^\\/_pgs\\/r\\/[a-f0-9]{40}\\/$/);
 const html=await readFile('web/dist/index.html','utf8');
 for(const file of ['icon.svg','manifest.webmanifest','style.css','app.js'])assert.ok(html.includes(base+file));
 const m=JSON.parse(await readFile('web/dist/manifest.webmanifest','utf8'));
 assert.equal(m.start_url,'/');assert.equal(m.scope,'/');assert.equal(m.icons[0].src,base+'icon.svg');
 assert.doesNotMatch(await readFile('web/dist/app.js','utf8'),/serviceWorker/);
});
`,
    [staticBuildWorkflowPath]: renderStaticBuildWorkflow(gameId),
    [staticReleaseWorkflowPath]: renderStaticReleaseCaller(publisherPin),
  };
}
