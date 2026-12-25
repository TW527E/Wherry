import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = readFileSync(new URL('../deploy/install.sh', import.meta.url), 'utf8');
const entrypoint = '\nmain "$@"\n';
assert.ok(installer.endsWith(entrypoint), 'load definitions only; never run the real installer from tests');
const definitions = installer.slice(0, -entrypoint.length);
// Run the definitions plus the probe from a real script file: the installer reads ${BASH_SOURCE[0]}
// under `set -u`, which is unbound with `bash -c`, and a piped /dev/stdin cannot be reopened on some
// hosts. A file path satisfies both without running the real entrypoint.
const invoke = (source: string, base = definitions) => {
  const dir = mkdtempSync(join(tmpdir(), 'wherry-deploy-'));
  try {
    const script = join(dir, 'probe.sh');
    writeFileSync(script, `${base}\n${source}`);
    return spawnSync('bash', [script], { encoding: 'utf8',
      env: { ...process.env, WHERRY_TEST_ROOT: fileURLToPath(new URL('../', import.meta.url)) } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('deployment uses shell fail-fast semantics and stops before later steps after failure', () => {
  const syntax = spawnSync('bash', ['-n'], { input: installer, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  const result = invoke(`main() { false; printf 'UNREACHABLE'; }; main`);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /UNREACHABLE/);
});

test('deployment accepts nonnumeric build users and reuses its template for a custom service name', () => {
  const result = invoke(`
SOURCE_DIR="$WHERRY_TEST_ROOT"
parse_args install --build-user builder --service wherry-test
check_source
[[ "$BUILD_USER" == builder && "$UNIT_TEMPLATE" == "$SOURCE_DIR/deploy/wherry.service" ]]
`);
  assert.equal(result.status, 0, result.stderr);
});

test('deployment dry-run copies prebuilt output only with no-build and excludes secret files in either mode', () => {
  for (const build of [0, 1]) {
    const result = invoke(`DRY_RUN=1; DO_BUILD=${build}; sync_source`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes('--exclude=dist'), build === 1);
    assert.ok(result.stdout.includes('--exclude=.env.*'));
    assert.ok(result.stdout.includes('--exclude=wherry.toml*'));
    assert.ok(result.stdout.includes('--exclude=*.session.json'));
    assert.ok(result.stdout.includes('install -m 0644'));
  }
});

test('the Docker build context excludes settings, backups and runtime state but includes the template', () => {
  const ignored = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8').split(/\r?\n/);
  for (const pattern of ['.env', '.env.*', 'wherry.toml*', 'data', 'x-session.json', '*.session.json']) assert.ok(ignored.includes(pattern), pattern);
  assert.ok(!ignored.includes('wherry.example.toml'));
  assert.match(readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8'), /^COPY package.json wherry\.example\.toml /m);
});

test('the pairing instructions stop a competing poller first and use the actual service paths', () => {
  const result = invoke('SERVICE_NAME=personal; SERVICE_GROUP=bridge; NODE_BIN=/usr/bin/node; PREFIX=/opt/bridge; DATA_DIR=/srv/bridge; print_next_steps');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /stop personal\.service[\s\S]*--working-directory=\/srv\/bridge \/usr\/bin\/node \/opt\/bridge\/dist\/cli\.js setup --telegram[\s\S]*restart personal\.service/);
  assert.doesNotMatch(result.stdout, /X_HANDLE=</);
});

/**
 * A server that still uses the names from before the project was called Wherry, in a directory of its own.
 * The installer may run these tests as root on a real server, so every path in the script is moved in there
 * and every command that changes the system is replaced.
 */
function oldServer(t: TestContext, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wherry-server-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = definitions.replace(/(["= ])\/(opt|var|etc)\//g, `$1${root}/$2/`);
  assert.doesNotMatch(base.replaceAll(root, '@'), /["= ]\/(opt|var|etc)\//, 'nothing real is left to touch');
  const unit = readFileSync(new URL('../deploy/wherry.service', import.meta.url), 'utf8')
    .replace(/^(User|Group)=.*/gm, '$1=crosspost').replace(/^WorkingDirectory=.*/m, 'WorkingDirectory=/opt/Twitter-Sharkey-Bluesky')
    .replace('/etc/wherry/wherry.env', '/etc/crosspost-bridge/crosspost-bridge.env').replace('/opt/Wherry', '/opt/Twitter-Sharkey-Bluesky')
    .replace('/var/lib/wherry', '/var/lib/crosspost-bridge').replace(/(=| )\/(opt|var|etc)\//g, `$1${root}/$2/`);
  const all: Record<string, string> = {
    'opt/Wherry/package.json': '{}', 'opt/Wherry/.env.example': '', 'opt/Wherry/.git/HEAD': 'x', 'opt/Wherry/deploy/wherry.service': readFileSync(new URL('../deploy/wherry.service', import.meta.url), 'utf8'),
    'opt/Twitter-Sharkey-Bluesky/package.json': '{}', 'opt/Twitter-Sharkey-Bluesky/dist/cli.js': '', 'opt/Twitter-Sharkey-Bluesky/node_modules/a.js': '',
    'var/lib/crosspost-bridge/crosspost.sqlite': 'posts',
    'var/lib/crosspost-bridge/wherry.toml': `data_dir = "${root}/var/lib/crosspost-bridge"\n[x]\nsession_file = "${root}/var/lib/crosspost-bridge/x-session.json"\nhandle = "crosspost"\n`,
    'var/backups/crosspost-bridge/old.tar.gz': '',
    'etc/crosspost-bridge/crosspost-bridge.env': `DATA_DIR=${root}/var/lib/crosspost-bridge\nX_PROFILE_DIR=${root}/var/lib/crosspost-bridge-x\nTELEGRAM_BOT_TOKEN=1:secret\n`,
    'etc/systemd/system/crosspost-bridge.service': unit, ...files,
  };
  for (const [name, content] of Object.entries(all)) { mkdirSync(join(root, dirname(name)), { recursive: true }); writeFileSync(join(root, name), content); }
  const tree = () => Object.fromEntries((readdirSync(root, { recursive: true }) as string[]).filter(name => statSync(join(root, name)).isFile() && !name.endsWith('.log') && !/-\d{14}\.tar\.gz$/.test(name)).sort().map(name => [name, readFileSync(join(root, name), 'utf8')]));
  const update = (options = '', extra = '') => {
    const result = invoke(`
SOURCE_DIR=${root}/opt/Wherry; NODE_BIN=/usr/bin/node
did() { echo "$*" >> ${root}/did.log; }
systemctl() { did systemctl "$@"; }
usermod() { did usermod "$@"; }; groupmod() { did groupmod "$@"; }
chown() { :; }; chmod() { :; }; mountpoint() { false; }; systemd-analyze() { :; }; journalctl() { :; }
id() { [[ "$2" == crosspost ]]; }
getent() { [[ "$1 $2" == "passwd crosspost" ]] && echo "crosspost:x:9:9::${root}/var/lib/crosspost-bridge:/bin/false"; }
runuser() { shift 3; "$@"; }
install() { local a=(); while (($#)); do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; command install "\${a[@]}"; }
build_app() { mkdir -p "$PREFIX/dist"; }
${extra}
parse_args update ${options}
check_source
cmd_update`, base);
    return { ...result, did: existsSync(join(root, 'did.log')) ? readFileSync(join(root, 'did.log'), 'utf8').trim().split('\n') : [] };
  };
  return { root, tree, update };
}

test('an update gives an installation with the old names the new ones, settings included', t => {
  const { root, tree, update } = oldServer(t, { 'etc/systemd/system/crosspost-bridge.service.d/mine.conf': '[Service]\nNice=5\n' });
  const result = update();
  assert.equal(result.status, 0, result.stderr);
  const after = tree();
  assert.deepEqual(Object.keys(after).filter(name => /crosspost-bridge|Twitter|before-rename/.test(name)), [], 'nothing keeps an old name');
  assert.equal(after['var/lib/wherry/crosspost.sqlite'], 'posts');
  assert.ok('var/backups/wherry/old.tar.gz' in after);
  assert.equal(after['var/lib/wherry/wherry.toml'], `data_dir = "${root}/var/lib/wherry"\n[x]\nsession_file = "${root}/var/lib/wherry/x-session.json"\nhandle = "crosspost"\n`);
  assert.equal(after['etc/wherry/wherry.env'], `DATA_DIR=${root}/var/lib/wherry\nX_PROFILE_DIR=${root}/var/lib/crosspost-bridge-x\nTELEGRAM_BOT_TOKEN=1:secret\n`, 'a similar name is something else');
  const unit = after['etc/systemd/system/wherry.service']!;
  for (const line of ['User=wherry', 'Group=wherry', `WorkingDirectory=${root}/var/lib/wherry`, `ExecStart=/usr/bin/node ${root}/opt/Wherry/dist/cli.js serve`]) assert.ok(unit.includes(`\n${line}\n`), line);
  assert.ok('etc/systemd/system/wherry.service.d/mine.conf' in after);
  assert.deepEqual(result.did.filter(line => !line.includes('is-')), [
    'systemctl stop crosspost-bridge.service', `usermod -d ${root}/var/lib/wherry -l wherry crosspost`, 'groupmod -n wherry crosspost',
    'systemctl disable crosspost-bridge.service', 'systemctl daemon-reload', 'systemctl enable wherry.service', 'systemctl restart wherry.service']);
  assert.doesNotMatch(result.stdout + result.stderr, /1:secret/);
});

test('an update that fails before the service is back leaves the old names as they were', t => {
  for (const [stage, extra] of Object.entries({ build: 'build_app() { mkdir -p "$PREFIX/dist"; false; }', unit: 'render_unit() { false; }', reload: 'daemon_reload() { false; }' })) {
    const { root, tree, update } = oldServer(t), before = tree();
    const result = update('', extra);
    assert.notEqual(result.status, 0, stage);
    assert.deepEqual(tree(), before, stage);
    assert.equal(result.did.at(-1), 'systemctl start crosspost-bridge.service', stage);
    if (stage !== 'build') assert.ok(result.did.includes(`usermod -d ${root}/var/lib/crosspost-bridge -l crosspost wherry`), stage);
  }
});

test('an update keeps what the owner chose, what is in the way and what is not part of the program', t => {
  const { root, tree, update } = oldServer(t, { 'var/lib/wherry/other': '', 'opt/Twitter-Sharkey-Bluesky/notes.txt': 'mine', 'opt/Twitter-Sharkey-Bluesky/wherry.toml': 'poll_seconds = 60\n' });
  const result = update('--user crosspost');
  assert.equal(result.status, 0, result.stderr);
  const after = tree();
  assert.equal(after['var/lib/crosspost-bridge/crosspost.sqlite'], 'posts');
  assert.equal(after['opt/Twitter-Sharkey-Bluesky/notes.txt'], 'mine');
  // The service used to run in the program directory, so the settings there were the ones in use.
  assert.equal(after['var/lib/crosspost-bridge/wherry.toml'], 'poll_seconds = 60\n');
  assert.ok(after['var/lib/crosspost-bridge/wherry.toml.unused']);
  const unit = after['etc/systemd/system/wherry.service']!;
  assert.ok(unit.includes('\nUser=crosspost\n') && unit.includes(`\nReadWritePaths=${root}/var/lib/crosspost-bridge\n`) && unit.includes(`\nEnvironmentFile=${root}/etc/wherry/wherry.env\n`));
  assert.ok(!result.did.some(line => line.startsWith('usermod')));
  // From now on the installed unit says where things are.
  const again = update();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(tree()['etc/systemd/system/wherry.service'], unit);
});
