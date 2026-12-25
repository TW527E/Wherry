#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { readFile, writeFile, chmod } from 'node:fs/promises';
import { refuseRoot } from './account.js';
import type { AppConfig } from './config.js';
import { readDotenv, type ConfigFile } from './config-file.js';
import { DATABASE_VERSION } from './migrations.js';
import { botReady, pairBot } from './pairing.js';
import { serve, startOver } from './service.js';
import { currentConfig } from './settings.js';
import { confirm, openTerminal, pendingSetup, setup, type Pending, type Terminal } from './setup.js';
import { Store } from './store.js';
import { createRuntime } from './app.js';
import { safeError } from './errors.js';
import { resolveBrowserPlan, verifyBrowserPlan } from './platforms/browser.js';
import { loginInteractive, exportSession, installSession } from './platforms/x.js';
import { parseSessionFile } from './platforms/session.js';
import type { Destination } from './types.js';

const usage = `wherry — keeps your posts in sync across platforms

Usage:
  wherry setup [--telegram | --all]
                               Move .env into wherry.toml and ask about settings you have not decided on
                               (--telegram: only connect the bot, and do the rest in its chat; --all: ask everything again)
  wherry serve                 Run the scheduler, worker and Web UI
  wherry once                  Run one collect + seal + publish cycle
  wherry status                Print jobs, batches and recent events
  wherry scan                  Collect sources only (never publishes)
  wherry publish <batchId>     Enqueue downstream publication for a sealed batch
  wherry schedule <iso> <text> Create a local scheduled post
  wherry backfill [batchId [dest,...]]
                               List synced posts a destination never got, or send one there
  wherry action <verb> <id>    skip | approve | mirror | retry | reconcile | cancel | deleted | retract
  wherry doctor                Validate configuration and report capabilities
  wherry login                 Open a visible browser to log into X once (saves the session)
  wherry export-session        Export the X login to X_SESSION_FILE (default: data/x-session.json)
  wherry import-session        Install the session file at X_SESSION_FILE into this machine's X profile

Settings come from the environment, then .env, then wherry.toml (or the file WHERRY_CONFIG names).
SOURCES lists the platforms whose posts are synced, DESTINATIONS the platforms they go to.
Nothing is posted to X unless X_PUBLISH=true and DESTINATIONS includes x; X forbids that kind of automation.`;

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === 'help' || command === '--help' || command === '-h') { console.log(usage); return 0; }
  // The environment proper, before .env joins it: setup and the bot may move that away.
  const env = { ...process.env }, interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const refusal = refuseRoot(argv, env);
  if (refusal) { console.error(refusal); return 1; }
  let start = command === 'serve';
  if (command === 'setup') {
    if (!interactive) throw new Error('setup asks questions, so run it in a terminal');
    const terminal = openTerminal();
    try {
      start = await guide(terminal, env, argv.includes('--telegram') ? 'telegram' : argv.includes('--all') ? 'all' : undefined)
        && await confirm(terminal, '現在就啟動服務嗎？啟動後，設定選單會出現在你和機器人的對話裡。', true);
    } finally { terminal.close(); }
    if (!start) return 0;
  }
  const pending: Pending = command === 'serve' || command === 'doctor' ? pendingSetup(env) : { questions: [], convertible: 0 };
  if (command === 'serve' && (pending.questions.length || pending.convertible) && !botReady(env)) await offerSetup(pending, interactive, env);
  for (const [key, value] of Object.entries(readDotenv().values)) if (value !== undefined) process.env[key] ??= value;
  if (start) { await serve(env); return 0; }
  const { config, file } = currentConfig(env);
  if (command === 'status' || command === 'doctor') {
    const store = new Store(config.databasePath);
    try { if (command === 'status') printStatus(store, config); else printDoctor(store, config, pending, file); } finally { store.close(); }
    return 0;
  }
  startOver(config);
  const runtime = createRuntime(config);
  try {
    switch (command) {
      case 'once': await runtime.once(); printStatus(runtime.store, config); return 0;
      case 'scan': await runtime.scan(); printStatus(runtime.store, config); return 0;
      case 'publish': {
        const batchId = argv[1];
        if (!batchId) throw new Error('publish requires a batch id');
        const batch = runtime.store.getBatch(batchId);
        if (!batch) throw new Error(`Unknown batch ${batchId}`);
        if (batch.state !== 'sealed') throw new Error(`Batch ${batchId} is ${batch.state}; only sealed batches can be published`);
        const now = new Date().toISOString();
        for (const destination of runtime.engine.destinationsFor(batch)) runtime.store.enqueue('publish', batchId, destination, now);
        await runtime.worker.run();
        printStatus(runtime.store, config);
        return 0;
      }
      case 'schedule': {
        const dueAt = argv[1], text = argv.slice(2).join(' ');
        if (!dueAt || !text) throw new Error('schedule requires an ISO timestamp and text');
        console.log(`scheduled batch ${runtime.engine.schedule({ text, dueAt })} for ${dueAt}`);
        return 0;
      }
      case 'backfill': {
        const [, batchId, list] = argv;
        if (!batchId) {
          const candidates = runtime.engine.backfillCandidates();
          if (!candidates.length) console.log('every synced post has reached all configured destinations');
          for (const item of candidates) console.log(`  ${item.id.padEnd(24)} ${item.rootCreatedAt} missing=${item.missing.join(',')} ${item.text.replace(/\s+/g, ' ').slice(0, 60)}`);
          return 0;
        }
        const queued = runtime.engine.backfill(batchId, list?.split(',').map(s => s.trim()).filter(Boolean) as Destination[] | undefined);
        console.log(`queued ${batchId} for ${queued.join(', ')}`);
        await runtime.worker.run();
        printStatus(runtime.store, config);
        return 0;
      }
      case 'action': {
        const [, verb, id] = argv as [string, Parameters<typeof runtime.engine.action>[0], string];
        runtime.engine.action(verb, id);
        console.log(`applied ${verb} to ${id}`);
        return 0;
      }
      case 'login': {
        if (!config.x.handle) throw new Error('X_ENABLED is false; enable X, or at least set X_HANDLE, before logging in');
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const result = await loginInteractive(config.x, { waitForEnter: async () => { await rl.question('登入完成後按 Enter 繼續…'); }, log: console.log });
          runtime.store.setSetting('x:session_state', result.authenticated ? 'authenticated' : 'error');
          if (result.authenticated) runtime.store.setSetting('x:session_handle', config.x.handle);
          console.log(result.authenticated ? `登入成功，session 已存到 ${config.x.profileDir}。之後 scan/serve 就能讀到你的推文了。`
            : result.account ? `登入的是 @${result.account}，不是設定的 @${config.x.handle}。請登出後改用正確帳號重跑 login。`
            : '看起來仍未通過登入（偵測到登入或驗證畫面）。請重跑 login 並確認完成登入後再按 Enter。');
          return result.authenticated ? 0 : 1;
        } finally { rl.close(); }
      }
      case 'export-session': {
        if (!config.x.handle) throw new Error('X_ENABLED is false; enable X, or at least set X_HANDLE, before exporting');
        const file = await exportSession(config.x);
        await writeFile(config.x.sessionFile, JSON.stringify(file), { encoding: 'utf8', mode: 0o600 });
        await chmod(config.x.sessionFile, 0o600);
        console.log(`已匯出 X session 到 ${config.x.sessionFile}（權限 600）。這是帳號登入憑證，請妥善保管、勿加入版控。`);
        console.log('用法：把這個檔案傳給 Telegram 機器人的「私人聊天」，或用 import-session 在伺服器安裝。');
        console.log('要改輸出位置請設定 X_SESSION_FILE 環境變數。');
        return 0;
      }
      case 'import-session': {
        if (!config.x.handle) throw new Error('X_ENABLED is false; enable X, or at least set X_HANDLE, before importing');
        const result = await installSession(config.x, parseSessionFile(await readFile(config.x.sessionFile)));
        runtime.store.setSetting('x:session_state', result.authenticated ? 'authenticated' : 'error');
        if (result.authenticated) runtime.store.setSetting('x:session_handle', config.x.handle);
        console.log(result.authenticated ? `session 已安裝到 ${config.x.profileDir} 並驗證成功。`
          : result.account ? `session 已安裝，但登入的是 @${result.account}，不是設定的 @${config.x.handle}。請用正確帳號重新 login 後再匯出。`
          : 'session 已安裝，但驗證時仍看到登入/驗證畫面；可能已過期，請在本機重新 login 後再匯出。');
        return result.authenticated ? 0 : 1;
      }
      default: console.log(usage); return 1;
    }
  } finally {
    await runtime.stop();
  }
}

function toolStatus(path: string): string {
  try { return `ok — ${execFileSync(path, ['-version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')[0]}`; }
  catch { return `problem — cannot run ${path}`; }
}

/** Returns whether the rest of the setup is waiting in Telegram. */
async function guide(terminal: Terminal, env: NodeJS.ProcessEnv, choice?: 'telegram' | 'all', agreed = false): Promise<boolean> {
  const fresh = !choice && !botReady(env) && pendingSetup(env).questions.includes('TELEGRAM_ENABLED');
  if (choice === 'telegram' || (fresh && await confirm(terminal, '要用 Telegram 機器人來設定嗎？這裡只要接好機器人，其他的都在 Telegram 裡按按鈕完成。選 n 就在這裡逐題回答。', true))) {
    return pairBot(terminal, env);
  }
  await setup(terminal, { env, all: choice === 'all', agreed });
  return false;
}

async function offerSetup({ questions, convertible }: Pending, interactive: boolean, env: NodeJS.ProcessEnv): Promise<void> {
  const open = questions.length ? `有還沒決定的設定：${questions.join('、')}。` : '';
  // A service has nobody to ask, and keeping .env is fine there.
  if (!interactive) { if (open) console.log(`${open}執行 setup 可以逐項設定。`); return; }
  const terminal = openTerminal();
  try {
    if (await confirm(terminal, `${open}${convertible ? '.env 可以自動搬進 wherry.toml。' : ''}現在設定嗎？選 n 就照目前的設定啟動。`, true)) await guide(terminal, env, undefined, true);
  } finally { terminal.close(); }
}

function printDoctor(store: Store, config: AppConfig, pending: Pending, file?: ConfigFile): void {
  const browser = resolveBrowserPlan({ choice: config.x.browser, executablePath: config.x.executablePath });
  let browserStatus: string;
  try { verifyBrowserPlan(browser); browserStatus = `ok — ${browser.description}`; }
  catch (error) { browserStatus = `problem — ${safeError(error)}`; }
  console.log(JSON.stringify({
    settingsFile: file ? { path: file.path, overriddenByEnvironment: [...file.settings.keys()].filter(name => process.env[name] !== undefined) } : null, undecidedSettings: pending.questions,
    mode: config.mode, paused: store.setting('paused', false), database: config.databasePath, databaseVersion: DATABASE_VERSION, destinations: config.destinations,
    sources: config.sources, reads: { x: config.x.enabled, bluesky: config.bluesky.enabled, sharkey: config.sharkey.enabled, telegram: config.sources.includes('telegram'), argon: config.sources.includes('argon') },
    xBrowser: { ...browser, status: browserStatus },
    xSession: store.setting<string>('x:session_state', config.x.enabled ? 'unknown' : 'disabled'),
    video: config.media.video ? { enabled: true, ffmpeg: toolStatus(config.media.ffmpegPath), ffprobe: toolStatus(config.media.ffprobePath) } : { enabled: false },
    telegram: { enabled: config.telegram.enabled, private: Boolean(config.telegram.privateChatId), public: Boolean(config.telegram.publicChatId) },
    argon: { enabled: config.argon.enabled, url: config.argon.enabled ? config.argon.baseUrl : undefined, credentials: Boolean(config.argon.username && config.argon.appPassword) },
    xWrites: config.destinations.includes('x') ? `on, at most ${config.x.publishDailyLimit} posts a day — X forbids scripting its website and may suspend the account` : 'off',
  }, null, 2));
}

function printStatus(store: Store, config: AppConfig): void {
  const jobs = store.jobs(20), batches = store.batches(10);
  console.log(`mode=${config.mode} destinations=${config.destinations.join(',') || '(none)'}${store.setting('paused', false) ? ' PAUSED' : ''}`);
  console.log(`jobs: ${jobs.length}`);
  for (const job of jobs) console.log(`  ${job.state.padEnd(10)} ${job.destination.padEnd(9)} attempts=${job.attempts} ${job.aggregateId}${job.error ? ` :: ${job.error}` : ''}`);
  console.log(`batches: ${batches.length}`);
  for (const batch of batches) console.log(`  ${batch.state.padEnd(8)} ${batch.id} (${batch.reason})`);
  for (const event of store.events(10)) console.log(`  [${event.level}] ${event.at} ${event.message}`);
}

main().then(code => { process.exitCode = code; }).catch((error: unknown) => {
  console.error(`error: ${safeError(error)}`);
  process.exitCode = 1;
});
