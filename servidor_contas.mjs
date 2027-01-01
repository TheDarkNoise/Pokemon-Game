/**
 * Private JSON account persistence for servidor.mjs.
 * One server process owns the account store. No schema migration.
 * Backups are complete, SHA-256-checked snapshots of committed JSON.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const KEEP = 3;
const BACKUP_NAME = /^contas-(\d{12})-([a-f0-9]{64})\.json$/;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const invalid = reason => Object.assign(new Error(reason), { code: 'ACCOUNT_INVALID' });
const fail = reason => Object.assign(new Error(reason), { code: 'ACCOUNT_STORE_UNSAFE' });

// Only validate the shape the existing server relies on. Nested game data,
// unknown keys, old password hashes and null/absent saves are kept verbatim.
export function validateAccounts(value) {
  if (!isObject(value)) throw invalid('account JSON root must be an object');
  for (const account of Object.values(value)) {
    if (!isObject(account) || typeof account.senha !== 'string' || !account.senha)
      throw invalid('invalid account record or missing password hash');
    if (account.save != null && !isObject(account.save))
      throw invalid('invalid player save object');
    if (account.token != null && typeof account.token !== 'string')
      throw invalid('invalid account session token');
    for (const key of ['time', 'caixa']) {
      if (account.save?.[key] != null && !Array.isArray(account.save[key]))
        throw invalid('invalid player party/storage list');
    }
  }
  return value;
}

function parseBytes(bytes) {
  try {
    return validateAccounts(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch (error) {
    // JSON.parse errors can include the source text (password hashes/tokens).
    if (error.code === 'ACCOUNT_INVALID') throw error;
    throw invalid('invalid UTF-8 or JSON');
  }
}

function lstatMaybe(file) {
  try { return fs.lstatSync(file); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function readRegular(file) {
  const stat = lstatMaybe(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink())
    throw fail('account store path is not a regular file');
  return fs.readFileSync(file);
}

function syncDirectory(dir) {
  // The target is Linux/ext4 on the Raspberry Pi. Windows does not
  // support opening a directory for fsync through Node's file API.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Temp file on the same filesystem; fsync bytes before atomic rename;
// fsync containing directory so the rename survives a Linux power loss.
function atomicWrite(file, bytes) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, '.' + path.basename(file) + '.tmp-' + crypto.randomUUID());
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
    syncDirectory(dir);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

function pathsFor(primary) {
  primary = path.resolve(primary);
  return { primary, dir: path.dirname(primary),
    backupDir: path.join(path.dirname(primary), 'contas-backups'),
    marker: path.join(path.dirname(primary), 'contas.initialized') };
}

function backupInventory(paths, logger) {
  const stat = lstatMaybe(paths.backupDir);
  if (!stat) return { valid: [], max: 0, exists: false };
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw fail('backup path is not a regular directory');
  const valid = [];
  let max = 0;
  for (const name of fs.readdirSync(paths.backupDir)) {
    const match = BACKUP_NAME.exec(name);
    if (!match) continue;
    const seq = Number(match[1]);
    max = Math.max(max, seq);
    const file = path.join(paths.backupDir, name);
    try {
      const bytes = readRegular(file);
      if (!bytes || digest(bytes) !== match[2]) throw invalid('backup checksum mismatch');
      parseBytes(bytes);
      valid.push({ seq, file, name, bytes, hash: match[2] });
    } catch (e) {
      // Only proven data corruption is skippable. Permission/I/O errors
      // block writes/recovery rather than treating unreadable data as absent.
      if (e.code !== 'ACCOUNT_INVALID') throw e;
      logger.warn('[accounts] Ignoring invalid backup: ' + name);
    }
  }
  valid.sort((a, b) => b.seq - a.seq);
  return { valid, max, exists: true };
}

function primaryState(paths) {
  const bytes = readRegular(paths.primary);
  if (!bytes) return { status: 'missing', bytes: null };
  try { return { status: 'valid', bytes, data: parseBytes(bytes) }; }
  catch (e) { if (e.code !== 'ACCOUNT_INVALID') throw e; return { status: 'invalid', bytes }; }
}

// A syntactically valid empty database is suspicious if the latest
// verified version contained players. This can also happen after a crash
// during deletion of the final account; do not make that ambiguity silent.
function suspiciousEmpty(state, inventory) {
  return state.status === 'valid' && Object.keys(state.data).length === 0 &&
    inventory.valid[0] && Object.keys(parseBytes(inventory.valid[0].bytes)).length > 0;
}

function ensureBackupDir(paths) {
  if (!lstatMaybe(paths.backupDir)) {
    fs.mkdirSync(paths.backupDir, { mode: 0o700 });
    syncDirectory(paths.dir);
  }
  const stat = fs.lstatSync(paths.backupDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('invalid backup directory');
}

function snapshot(paths, bytes, logger, inventory = null) {
  parseBytes(bytes);
  ensureBackupDir(paths);
  inventory ||= backupInventory(paths, logger);
  const hash = digest(bytes);
  if (inventory.valid[0]?.hash !== hash) {
    if (inventory.max >= 999999999999) throw fail('backup sequence exhausted');
    const seq = inventory.max + 1;
    const name = 'contas-' + String(seq).padStart(12, '0') + '-' + hash + '.json';
    const file = path.join(paths.backupDir, name);
    atomicWrite(file, bytes);
    const written = readRegular(file);
    if (!written || digest(written) !== hash || !written.equals(bytes))
      throw fail('new backup could not be verified');
    parseBytes(written);
    inventory.max = seq;
    inventory.valid.unshift({seq, name, file, bytes: written, hash});
  }
  // All entries in this inventory have already been read and validated.
  // Never prune invalid evidence; retain the three newest valid snapshots.
  for (const old of inventory.valid.slice(KEEP)) fs.unlinkSync(old.file);
  if (inventory.valid.length > KEEP) syncDirectory(paths.backupDir);
  inventory.valid = inventory.valid.slice(0, KEEP);
  return inventory;
}

function ensureMarker(paths) {
  const marker = readRegular(paths.marker);
  if (!marker) atomicWrite(paths.marker, Buffer.from('account-store-initialized\n'));
  else if (marker.toString('utf8') !== 'account-store-initialized\n')
    throw fail('invalid account initialization marker');
}

// Read-only CLI inspection: no personal account content is printed.
export function inspectAccounts(primary, { logger = console } = {}) {
  const paths = pathsFor(primary);
  const state = primaryState(paths);
  const inventory = backupInventory(paths, logger);
  return { primary: suspiciousEmpty(state, inventory) ? 'suspect-empty' : state.status,
    initialized: !!lstatMaybe(paths.marker),
    validBackups: inventory.valid.map(({name, bytes}) => ({ name, accounts: Object.keys(parseBytes(bytes)).length })) };
}

// Explicit, offline recovery only (server must be stopped). An old valid
// snapshot may roll back passwords, roles, deletions, tokens and progress.
export function recoverAccounts(primary, { logger = console } = {}) {
  const paths = pathsFor(primary);
  const state = primaryState(paths);
  const inventory = backupInventory(paths, logger);
  if (state.status === 'valid' && !suspiciousEmpty(state, inventory))
    throw fail('primary is valid; refusing rollback');
  const latest = inventory.valid[0];
  if (!latest) throw fail('no validated backup; original untouched');
  ensureMarker(paths);
  let quarantine = null;
  if (state.bytes) {
    quarantine = path.join(paths.dir, 'contas.corrupt-' + crypto.randomUUID() + '.json');
    atomicWrite(quarantine, state.bytes);
    if (!readRegular(quarantine)?.equals(state.bytes)) throw fail('corrupt original preservation failed');
  }
  // Verify original has not changed during recovery. Not a multi-writer lock.
  const current = readRegular(paths.primary);
  if (state.bytes ? !current?.equals(state.bytes) : current !== null)
    throw fail('primary changed during recovery');
  atomicWrite(paths.primary, latest.bytes);
  if (!readRegular(paths.primary)?.equals(latest.bytes)) throw fail('restored file verification failed');
  logger.warn('[accounts] RECOVERED from ' + latest.name + '; review possible account/security rollback before restarting.');
  return { backup: latest.name, quarantine: quarantine && path.basename(quarantine), accounts: Object.keys(parseBytes(latest.bytes)).length };
}

export function openAccountStore(primary, { logger = console } = {}) {
  const paths = pathsFor(primary);
  let state = primaryState(paths);
  const inventory = backupInventory(paths, logger);
  const marker = lstatMaybe(paths.marker);
  // A missing file with any prior store evidence is NOT a fresh install.
  if (state.status === 'missing' && !marker && !inventory.exists) {
    atomicWrite(paths.primary, Buffer.from('{}'));
    state = primaryState(paths);
  }
  const status = suspiciousEmpty(state, inventory) ? 'suspect-empty' : state.status;
  if (status !== 'valid') {
    throw fail('primary ' + status + '; refusing to start with empty accounts. ' +
      inventory.valid.length + ' validated backup(s). Stop the server and use --inspect / --recover after reviewing rollback risk.');
  }
  if (inventory.valid[0] && inventory.valid[0].hash !== digest(state.bytes))
    logger.warn('[accounts] Primary differs from newest backup; possible interrupted backup or manual restore. Keeping prior validated snapshots.');
  ensureMarker(paths);
  snapshot(paths, state.bytes, logger);
  let expected = state.bytes;
  // Do not change any serialised fields. Null-prototype dictionary avoids
  // interpreting inherited Object properties as account names.
  const accounts = Object.assign(Object.create(null), state.data);
  return {
    accounts,
    save() {
      const onDisk = readRegular(paths.primary);
      if (!onDisk || !onDisk.equals(expected))
        throw fail('primary changed/disappeared while server was running; refusing to overwrite');
      const bytes = Buffer.from(JSON.stringify(accounts, null, 2), 'utf8');
      parseBytes(bytes);
      // Avoid duplicate writes on shutdown / unchanged game state.
      if (bytes.equals(expected)) return false;
      // Previous verified snapshot already exists. Ensure it is still
      // available before touching primary, then record the new commit.
      const backups = snapshot(paths, expected, logger);
      atomicWrite(paths.primary, bytes);
      if (!readRegular(paths.primary)?.equals(bytes)) throw fail('primary verification failed');
      expected = bytes;
      snapshot(paths, bytes, logger, backups);
      return true;
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, file] = process.argv.slice(2);
  try {
    if (!file || !['--inspect', '--recover'].includes(mode)) throw new Error('Usage: node servidor_contas.mjs --inspect|--recover <contas.json>');
    console.log(JSON.stringify(mode === '--inspect' ? inspectAccounts(file) : recoverAccounts(file), null, 2));
  } catch (e) {
    console.error('[accounts] ' + (e.code || 'ERROR') + ': ' + e.message);
    process.exitCode = 1;
  }
}
