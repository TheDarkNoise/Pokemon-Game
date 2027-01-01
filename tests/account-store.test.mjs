import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAccountStore, inspectAccounts, recoverAccounts, validateAccounts } from '../servidor_contas.mjs';

const logger = { warn() {} };
const acct = (rev = 0) => ({ senha: 'legacy-hash', email: 'fictional@example.invalid',
  token: 'fictional-token', rev, codigo: 'fake-recovery-code',
  save: { nome: 'Test 🐉', dinheiro: 123, time: [{ dex: 25, ivs: { hp: 1 } }], caixa: [],
    modFuture: { unknown: [1, null, 'á'] } }, futureField: true });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pokemon-account-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'contas.json');
  return { dir, file, backups: path.join(dir, 'contas-backups'),
    open: () => openAccountStore(file, { logger }), inspect: () => inspectAccounts(file, { logger }),
    recover: () => recoverAccounts(file, { logger }) };
}
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const write = (f, data) => fs.writeFileSync(f, JSON.stringify(data));
const backupFiles = dir => fs.readdirSync(dir).filter(x => /^contas-\d{12}-/.test(x));

test('fresh install creates durable empty JSON + marker + validated backup', t => {
  const f = fixture(t), s = f.open();
  assert.deepEqual(Object.keys(s.accounts), []);
  assert.deepEqual(read(f.file), {});
  assert.equal(f.inspect().validBackups.length, 1);
  assert.equal(f.inspect().initialized, true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(f.backups).mode & 0o777, 0o700);
  }
});
test('existing legacy data round trips and no fields altered', t => {
  const f = fixture(t), old = { ash: acct(), misty: { senha: 'salt:hash', save: null } };
  write(f.file, old);
  const bytes = fs.readFileSync(f.file), s = f.open();
  assert.deepEqual({...s.accounts}, old);
  assert.deepEqual(fs.readFileSync(f.file), bytes);
  s.accounts.ash.rev++;
  assert.equal(s.save(), true);
  assert.deepEqual(read(f.file), {...old, ash: {...old.ash, rev: 1}});
  assert.deepEqual({...f.open().accounts}, read(f.file));
});
test('rotates 3 most recent distinct valid versions including latest', t => {
  const f = fixture(t), s = f.open();
  for (let i=1; i<=7; i++) { s.accounts.ash = acct(i); assert.equal(s.save(), true); }
  const snapshots = f.inspect().validBackups;
  assert.equal(snapshots.length, 3);
  assert.equal(backupFiles(f.backups).length, 3);
  assert.deepEqual(snapshots.map(x=>read(path.join(f.backups, x.name)).ash.rev), [7,6,5]);
  assert.equal(s.save(), false);
  assert.deepEqual(f.inspect().validBackups, snapshots);
});
test('a malformed primary never silently starts empty', t => {
  const f = fixture(t); fs.writeFileSync(f.file, '{"ash":');
  assert.throws(f.open, /refusing to start with empty accounts/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{"ash":');
  assert.throws(f.recover, /no validated backup/);
});
test('wrong but valid JSON structure is rejected without replacing original', t => {
  const f = fixture(t); fs.writeFileSync(f.file, '[]');
  assert.throws(f.open, /primary invalid/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '[]');
  assert.throws(()=>validateAccounts({ ash: {save:{}} }), /invalid account record/);
  assert.throws(()=>validateAccounts({ ash: {...acct(), save:{time:'bad'}} }), /invalid player party/);
});
test('invalid UTF-8 is detected rather than silently replaced', t => {
  const f = fixture(t); const bytes = Buffer.from([0x7b,0x22,0xff,0x22,0x7d]);
  fs.writeFileSync(f.file,bytes); assert.throws(f.open,/primary invalid/);
  assert.deepEqual(fs.readFileSync(f.file),bytes);
});
test('missing primary after initialization is not fresh install', t => {
  const f = fixture(t), s = f.open(); s.accounts.ash = acct(3); s.save();
  fs.unlinkSync(f.file); assert.throws(f.open,/primary missing/);
  assert.equal(fs.existsSync(f.file), false);
  const result = f.recover(); assert.equal(result.quarantine,null);
  assert.equal(read(f.file).ash.rev,3);
});
test('explicit recovery preserves corrupted bytes and restores newest valid backup', t => {
  const f = fixture(t), s = f.open();
  s.accounts.ash=acct(1); s.save(); s.accounts.ash.rev=2; s.save();
  const original = Buffer.from('{"ash":corrupt fake');
  fs.writeFileSync(f.file, original);
  assert.throws(f.open,/primary invalid/);
  const result=f.recover();
  assert.deepEqual(fs.readFileSync(path.join(f.dir,result.quarantine)),original);
  assert.equal(read(f.file).ash.rev,2);
  assert.equal(f.inspect().validBackups.length,3);
  assert.throws(f.recover,/primary is valid/);
});
test('checksum mismatch even in parseable backup falls back to next valid', t => {
  const f = fixture(t), s = f.open();
  s.accounts.ash=acct(1); s.save(); s.accounts.ash.rev=2; s.save();
  const newest=f.inspect().validBackups[0].name;
  write(path.join(f.backups,newest),{ash:acct(999)});
  fs.writeFileSync(f.file,'broken');
  const r=f.recover();
  assert.notEqual(r.backup,newest); assert.equal(read(f.file).ash.rev,1);
  assert.equal(fs.existsSync(path.join(f.backups,newest)),true);
});
test('no valid backups leaves corrupt primary and backups untouched', t => {
  const f=fixture(t),s=f.open();s.accounts.ash=acct();s.save();
  for (const name of backupFiles(f.backups)) fs.writeFileSync(path.join(f.backups,name),'bad');
  fs.writeFileSync(f.file,'bad-primary');
  assert.throws(f.recover,/no validated backup/);
  assert.equal(fs.readFileSync(f.file,'utf8'),'bad-primary');
});
test('known initialized but no primary or backup fails closed', t => {
  const f=fixture(t); f.open(); fs.unlinkSync(f.file);
  fs.rmSync(f.backups,{recursive:true}); assert.throws(f.open,/primary missing/);
  assert.equal(fs.existsSync(f.file),false);
});
test('external replacement with valid JSON is not overwritten', t => {
  const f=fixture(t),s=f.open();s.accounts.ash=acct(1);s.save();
  write(f.file,{ash:acct(42)});s.accounts.ash.rev=2;
  assert.throws(()=>s.save(),/primary changed/);assert.equal(read(f.file).ash.rev,42);
});
test('invalid in-memory save leaves prior commit intact', t => {
  const f=fixture(t),s=f.open();s.accounts.ash=acct();s.save();
  const before=fs.readFileSync(f.file);s.accounts.ash.save=[];
  assert.throws(()=>s.save(),/invalid player save object/);
  assert.deepEqual(fs.readFileSync(f.file),before);
});
test('rename failure before primary commit preserves last primary and backups', t => {
  const f=fixture(t),s=f.open();s.accounts.ash=acct(1);s.save();
  const orig=fs.renameSync;fs.renameSync=(a,b)=>{if(b===f.file)throw Object.assign(new Error('injected rename failure'),{code:'EIO'});return orig(a,b);};
  try {s.accounts.ash.rev=2; assert.throws(()=>s.save(),/injected rename failure/);}
  finally {fs.renameSync=orig;}
  assert.equal(read(f.file).ash.rev,1);
  assert.equal(read(path.join(f.backups,f.inspect().validBackups[0].name)).ash.rev,1);
  assert.equal(fs.readdirSync(f.dir).some(x=>x.includes('.tmp-')),false);
});
test('backup failure after primary commit retains committed primary and prior backup; restart reseeds', t => {
  const f=fixture(t),s=f.open();s.accounts.ash=acct(1);s.save();
  const orig=fs.renameSync;fs.renameSync=(a,b)=>{if(b.startsWith(f.backups+path.sep))throw Object.assign(new Error('injected backup failure'),{code:'ENOSPC'});return orig(a,b);};
  try {s.accounts.ash.rev=2; assert.throws(()=>s.save(),/injected backup failure/);}
  finally {fs.renameSync=orig;}
  assert.equal(read(f.file).ash.rev,2);
  assert.equal(read(path.join(f.backups,f.inspect().validBackups[0].name)).ash.rev,1);
  assert.equal(f.open().accounts.ash.rev,2);
  assert.equal(read(path.join(f.backups,f.inspect().validBackups[0].name)).ash.rev,2);
});
test('fsync failure before primary rename retains prior primary', t => {
  const f=fixture(t),s=f.open();s.accounts.ash=acct(1);s.save();
  const orig=fs.fsyncSync;fs.fsyncSync=()=>{throw Object.assign(new Error('injected fsync failure'),{code:'EIO'});};
  try {s.accounts.ash.rev=2;assert.throws(()=>s.save(),/injected fsync failure/);}
  finally {fs.fsyncSync=orig;}
  assert.equal(read(f.file).ash.rev,1);
});
test('orphan partial temporary file is not selected for recovery', t => {
  const f=fixture(t),s=f.open();s.accounts.ash=acct(1);s.save();
  fs.writeFileSync(path.join(f.dir,'.contas.json.tmp-crashed'),'partial');
  assert.equal(f.open().accounts.ash.rev,1);
  assert.equal(fs.existsSync(path.join(f.dir,'.contas.json.tmp-crashed')),true);
});
test('symlink primary fails closed rather than replacing linked data', t => {
  const f=fixture(t), other=path.join(f.dir,'other.json');write(other,{ash:acct(1)});
  fs.symlinkSync(other,f.file);
  assert.throws(f.open,/not a regular file/);assert.equal(read(other).ash.rev,1);
});
test('inspection does not create missing files or disclose account data', t => {
  const f=fixture(t);assert.deepEqual(f.inspect(),{primary:'missing',initialized:false,validBackups:[]});
  assert.deepEqual(fs.readdirSync(f.dir),[]);
  const s=f.open();s.accounts.ash=acct();s.save();
  const inspected=JSON.stringify(f.inspect());
  assert.equal(inspected.includes('fictional-token'),false);
  assert.equal(inspected.includes('legacy-hash'),false);
});
test('unexpected valid empty JSON is suspicious when latest backup contains players', t => {
  const f=fixture(t),s=f.open();s.accounts.ash=acct(7);s.save();
  fs.writeFileSync(f.file,'{}');
  assert.equal(f.inspect().primary,'suspect-empty');
  assert.throws(f.open,/suspect-empty/);
  const r=f.recover();
  assert.equal(fs.readFileSync(path.join(f.dir,r.quarantine),'utf8'),'{}');
  assert.equal(read(f.file).ash.rev,7);
});
test('intentional deletion of final account survives a normal committed restart',t=>{
  const f=fixture(t),s=f.open();s.accounts.ash=acct(1);s.save();delete s.accounts.ash;s.save();
  assert.equal(f.inspect().primary,'valid');assert.deepEqual(Object.keys(f.open().accounts),[]);
});
