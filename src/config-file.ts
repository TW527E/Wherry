import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { parse, TomlError } from 'smol-toml';
import { settingKinds } from './config.js';

/** What `wherry.toml` says, by environment name: `handle` under `[x]` is X_HANDLE. `key` is how the file spells it. */
export interface ConfigFile { path: string; settings: Map<string, { key: string; value: string; list: boolean }> }

export function readDotenv() {
  const source = existsSync('.env') ? readFileSync('.env', 'utf8') : '';
  const values = parseEnv(source.replace(/^\uFEFF/, ''));
  // Node keeps the export prefix when there is nothing after the equals sign.
  for (const key of Object.keys(values)) {
    const name = /^export\s+(\w+)$/.exec(key)?.[1];
    if (name && values[key] === '') {
      if (Object.hasOwn(values, name)) throw new Error(`Ambiguous duplicate ${name} in .env; use "" for an empty exported value`);
      values[name] = '';
      delete values[key];
    }
  }
  return { source, values };
}

/** Where the settings file is, or belongs: a server keeps it in its data directory, the only place it can write to. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  const places = env.WHERRY_CONFIG ? [env.WHERRY_CONFIG] : ['wherry.toml', ...env.DATA_DIR ? [join(env.DATA_DIR, 'wherry.toml')] : []];
  return resolve(places.find(place => existsSync(place)) ?? places.at(-1)!);
}

/** Read the settings file, if there is one. It is only required when WHERRY_CONFIG names it. */
export function readConfigFile(env: NodeJS.ProcessEnv = process.env): ConfigFile | undefined {
  const path = configPath(env);
  let source: string;
  try { source = readFileSync(path, 'utf8'); }
  catch (error) {
    if (!env.WHERRY_CONFIG && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Cannot read the settings file: ${(error as Error).message}`);
  }
  return parseConfig(source, path);
}

/** DATA_DIR as `loadConfig` will find it, or undefined when nothing sets it. */
export function dataDirectory(env: NodeJS.ProcessEnv): string | undefined {
  const all = { ...readDotenv().values, ...env };
  return all.DATA_DIR || readConfigFile(all)?.settings.get('DATA_DIR')?.value || undefined;
}

export function parseConfig(source: string, path: string): ConfigFile {
  const settings: ConfigFile['settings'] = new Map();
  const collect = (table: object, parents: string[]): void => {
    const entries = Object.entries(table);
    if (!entries.length && parents.length) {
      const name = parents.join('_').toUpperCase(), known = settingKinds();
      if (known.has(name) || ![...known.keys()].some(key => key.startsWith(name + '_'))) throw new Error(`${path}: unknown setting ${parents.join('.')}`);
    }
    for (const [name, value] of entries) {
      const keys = [...parents, name], key = keys.join('.'), setting = keys.join('_').toUpperCase();
      if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) { collect(value, keys); continue; }
      const list = Array.isArray(value) && value.every(item => typeof item === 'string');
      if (!list && !['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`${path}: ${key} must be text, a number, true, false or a list of texts`);
      const twin = settings.get(setting);
      if (twin) throw new Error(`${path}: ${key} and ${twin.key} are the same setting`);
      settings.set(setting, { key, list, value: list ? value.join(',') : String(value) });
    }
  };
  try { collect(parse(source), []); }
  catch (error) {
    // The parser's own message quotes the lines around the mistake, and those may hold a token.
    if (error instanceof TomlError) throw new Error(`${path}: line ${error.line}, column ${error.column}: ${error.message.split('\n')[0]}`);
    throw error;
  }
  return { path, settings };
}
