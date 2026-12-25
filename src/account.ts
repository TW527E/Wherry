import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDirectory } from './config-file.js';

const program = fileURLToPath(new URL('cli.js', import.meta.url));
const quote = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** The systemd services that run Wherry, as `deploy/install.sh` writes their units. */
function services(directory: string): Array<Record<string, string>> {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter(name => name.endsWith('.service') && existsSync(resolve(directory, name)))
    .map(name => Object.fromEntries([...readFileSync(resolve(directory, name), 'utf8').matchAll(/^(\w+)=(.*)$/gm)].map(([, key, value]) => [key, value!.trim()])))
    .filter(unit => unit.ExecStart?.endsWith('/dist/cli.js serve') && ['User', 'Group', 'EnvironmentFile', 'WorkingDirectory', 'ReadWritePaths'].every(key => unit[key]));
}

/**
 * The service's own account cannot open the files root creates, and the service then fails to start.
 * Returns what to say instead of running the command when root is about to do that.
 */
export function refuseRoot(args: string[], env: NodeJS.ProcessEnv, uid = process.getuid?.(), units = '/etc/systemd/system'): string | undefined {
  if (process.platform !== 'linux' || uid !== 0) return undefined;
  const dataDir = dataDirectory(env);
  const directory = resolve(dataDir ?? 'data');
  // Without a DATA_DIR, running the service's program or working in one of its directories is meant for the service too.
  const service = services(units).find(unit => {
    const script = unit.ExecStart!.split(' ')[1]!;
    return dataDir ? unit.ReadWritePaths!.split(' ').includes(directory)
      : script === program || [unit.WorkingDirectory, resolve(script, '../..')].includes(process.cwd());
  });
  const owner = statSync(directory, { throwIfNoEntry: false });
  if (service ? service.User === 'root' : !owner?.uid) return undefined;
  if (service) {
    // systemd expands `$` in the command it is given.
    const command = [...service.ExecStart!.split(' ').slice(0, 2), ...args].map(word => quote(word.replaceAll('$', '$$$$')));
    return `先停下來：Wherry 的服務用 ${service.User} 帳號執行，你現在是 root。
root 寫的檔案 ${service.User} 打不開，服務會因此無法啟動。請改用這個命令：

  systemd-run --pty --wait --collect --uid=${service.User} --gid=${service.Group} \\
    --property=EnvironmentFile=${service.EnvironmentFile} \\
    --working-directory=${service.WorkingDirectory} ${command.join(' ')}`;
  }
  const [name, , , , , home] = account(owner!.uid);
  const command = [...name ? ['runuser', '-u', name, '--', 'env', `HOME=${home}`] : ['setpriv', `--reuid=${owner!.uid}`, `--regid=${owner!.gid}`, '--clear-groups', 'env'],
    ...dataDir ? [`DATA_DIR=${directory}`] : [], process.execPath, ...process.execArgv, process.argv[1]!, ...args].map(quote);
  return `先停下來：資料目錄 ${directory} 屬於 ${name || `UID ${owner!.uid}`}，你現在是 root。
root 寫的檔案那個帳號打不開，之後用它執行就會失敗。請改用這個命令：

  ${command.join(' ')}

如果以後都要用 root 執行，先把資料交給 root：chown -R root:root ${quote(directory)}`;
}

function account(uid: number): string[] {
  try { return execFileSync('getent', ['passwd', String(uid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(':'); }
  catch { return []; }
}
