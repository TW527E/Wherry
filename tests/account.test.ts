import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chownSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refuseRoot } from '../src/account.js';

const linuxOnly = { skip: process.platform !== 'linux' };
// The installer runs these tests as root, so the other account cannot just be whoever runs them.
const other = process.getuid?.() || 1;

/** An empty working directory with a data directory of another account and a place for systemd units. */
function server(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wherry-account-'))), before = process.cwd();
  const data = join(root, 'state'), units = join(root, 'units'), code = join(root, 'code');
  for (const directory of [data, units, code]) mkdirSync(directory);
  chownSync(data, other, process.getgid?.() || 1);
  process.chdir(code);
  t.after(() => { process.chdir(before); rmSync(root, { recursive: true, force: true }); });
  const install = (user: string, directory = data) => writeFileSync(join(units, 'bridge.service'), `[Service]
User=${user}
Group=bridge
WorkingDirectory=${directory}
EnvironmentFile=/etc/bridge.env
# ExecStart=/not/this serve
ExecStart=/usr/bin/node ${code}/dist/cli.js serve
ReadWritePaths=${data}
`);
  return { data, units, code, install };
}

test('root is sent to the account that owns the data, and nobody else is stopped', linuxOnly, t => {
  const { data, units, code } = server(t), env = { DATA_DIR: data };
  const refusal = refuseRoot(['schedule', '2030-01-01T00:00:00Z', "it's $5"], env, 0, units);
  assert.ok(refusal?.includes(`DATA_DIR=${data} `) && refusal.includes(` schedule 2030-01-01T00:00:00Z 'it'\\''s $5'\n`), refusal);
  assert.match(refusal!, /^ {2}(runuser -u \S+ -- env HOME=|setpriv --reuid=\d+ )/m);
  assert.equal(refuseRoot(['doctor'], env, other, units), undefined, 'the account itself');
  writeFileSync('.env', `DATA_DIR=${data}\n`);
  assert.ok(refuseRoot(['doctor'], {}, 0, units), '.env names the directory');
  writeFileSync('.env', '');
  writeFileSync('wherry.toml', `data_dir = "${data}"\n`);
  assert.ok(refuseRoot(['doctor'], {}, 0, units), 'wherry.toml names the directory');
  assert.equal(refuseRoot(['doctor'], { DATA_DIR: join(code, 'new') }, 0, units), undefined, 'a directory that is not there yet becomes root\'s own');
});

test('root is given the command that runs in the environment of the installed service', linuxOnly, t => {
  const { data, units, code, install } = server(t);
  install('bridge');
  const expected = `  systemd-run --pty --wait --collect --uid=bridge --gid=bridge \\
    --property=EnvironmentFile=/etc/bridge.env \\
    --working-directory=${data} /usr/bin/node ${code}/dist/cli.js setup --telegram`;
  for (const env of [{ DATA_DIR: data }, {}, { DATA_DIR: '' }]) assert.ok(refuseRoot(['setup', '--telegram'], env, 0, units)?.includes(expected), JSON.stringify(env));
  assert.ok(refuseRoot(['schedule', 'now', 'costs $HOME'], {}, 0, units)?.endsWith(` schedule now 'costs $$HOME'`), 'systemd would replace a single $');
  assert.equal(refuseRoot(['doctor'], { DATA_DIR: code + '/mine' }, 0, units), undefined, 'a separate instance of root\'s own');
  process.chdir(data);
  assert.ok(refuseRoot(['doctor'], {}, 0, units), 'inside the data directory');
  process.chdir(units);
  assert.equal(refuseRoot(['doctor'], {}, 0, units), undefined, 'somewhere else');
  install('bridge', units);
  assert.ok(refuseRoot(['doctor'], {}, 0, units), 'where the service of an older installation works');
  install('root');
  assert.equal(refuseRoot(['doctor'], { DATA_DIR: data }, 0, units), undefined, 'a service that runs as root');
});
