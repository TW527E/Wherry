import { constants, copyFileSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRuntime, createWeb } from './app.js';
import type { AppConfig } from './config.js';
import { safeError } from './errors.js';
import { currentConfig } from './settings.js';
import { Store } from './store.js';
import { SettingsPanel } from './telegram-settings.js';

/** What still holds when a preview ends. Everything else in it is about posts that were never sent. */
const KEPT = ['mention:x:*', 'telegram:bot_id', 'telegram:update_offset', 'telegram:inbox', 'settings:greeted', 'x:session_state', 'x:session_handle'];

/** Going live from a preview begins with an empty record: a post the preview "sent" would otherwise count as published. */
export function startOver({ mode, databasePath: path, sources }: AppConfig, now = new Date()): string | undefined {
  if (mode !== 'live' || !existsSync(path)) return undefined;
  const preview = new Store(path);
  let release: (() => void) | undefined;
  try {
    const since = preview.setting<string | boolean>('start_over', false);
    if (!since) return undefined;
    release = preview.acquireRuntimeLock();
    if (preview.hasRealReceipt()) { preview.setSetting('start_over', false); return undefined; }
    const kept = KEPT.flatMap(pattern => preview.settingsLike(pattern));
    const base = `${path.replace(/\.sqlite$/, '')}.preview-${now.toISOString().replace(/[-:]|\.\d+/g, '')}`;
    let aside = `${base}.sqlite`;
    for (let suffix = 1; existsSync(aside); suffix++) aside = `${base}-${suffix}.sqlite`;
    // Checkpoint and detach the WAL before replacing the database in one rename.
    preview.db.exec('PRAGMA journal_mode=DELETE');
    preview.close();
    const stage = mkdtempSync(`${path}.new-`), next = join(stage, basename(path));
    try {
      const fresh = new Store(next);
      try {
        for (const [key, value] of kept) fresh.setSetting(key, value);
        for (const platform of sources) fresh.setSetting(`baseline:${platform}`, typeof since === 'string' ? since : now.toISOString());
        fresh.event('info', `Live mode started with a new record; the preview is kept as ${basename(aside)}`);
      } finally { fresh.close(); }
      copyFileSync(path, aside, constants.COPYFILE_EXCL);
      renameSync(next, path);
    } finally { rmSync(stage, { recursive: true, force: true }); }
    return aside;
  } finally { if (preview.isOpen) preview.close(); release?.(); }
}

/** Runs until told to stop, starting again by itself whenever settings are changed from Telegram. */
export async function serve(env: NodeJS.ProcessEnv, panel = new SettingsPanel(env)): Promise<void> {
  let quitting = false;
  let stop!: () => void;
  const quit = new Promise<void>(resolve => { stop = () => { quitting = true; resolve(); }; });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    for (let first = true; !quitting; first = false) {
      const changed = panel.changed(), { config } = currentConfig(env);
      startOver(config);
      const runtime = createRuntime(config, panel);
      try {
        const app = await createWeb(runtime);
        try {
          await app.listen({ host: config.host, port: config.port });
          if (quitting) return;
          runtime.store.event('info', first ? `Service started in ${config.mode} mode on ${config.host}:${config.port}` : 'New settings are in use');
          console.log(first ? `wherry listening on http://${config.host}:${config.port} (mode=${config.mode})` : `settings changed from Telegram; now running with them (mode=${config.mode})`);
          if (config.mode !== 'live') console.log('preview mode: no remote publication is performed');
          runtime.start();
          void runtime.once().catch(error => runtime.store.event('error', `Startup cycle failed: ${safeError(error)}`));
          // What is being sent is sent first; the bot keeps answering meanwhile.
          await Promise.race([quit, changed.then(() => runtime.idle())]);
        } finally { await app.close(); }
      } finally { await runtime.stop(); }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
