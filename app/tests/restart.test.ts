/* Runnable restart tests — `npx tsx tests/restart.test.ts` (no framework).
   "Restart server" must leave the server like a fresh install while keeping
   everything permanent: videos, users, settings, secrets, favorites, folders and
   the installed tools. Covers resetTemporaryData().

   SV_DATA_DIR points at a throwaway directory, and a fake yt-dlp there records
   its arguments, so neither the developer's data nor real yt-dlp is touched. */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-restart-'));
process.env['SV_DATA_DIR'] = TMP;

const at = (rel: string) => path.join(TMP, rel);
function write(rel: string, body = 'x') {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), body);
}

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log('PASS:', name); }
  catch (e) { console.error('FAIL:', name, '\n  ', (e as Error).message); process.exitCode = 1; }
}

(async () => {
  const { resetTemporaryData } = await import('../src/services/maintenance');

  const KEEP = [
    'config.json', 'secrets.json', 'users.json', 'favorites.json', 'download-queue.json',
    'deno/bin/deno', 'media/Shows/episode.mp4', 'media/Shows/.downloaded.txt',
  ];
  const WIPE = [
    'cookies.txt', 'meta-cache.json', 'thumbnails/abc.jpg',
    'media/Shows/abc.mp4.part', 'media/Shows/abc.f137.mp4.ytdl',
  ];
  for (const rel of [...KEEP, ...WIPE]) write(rel);
  fs.mkdirSync(at('media/Empty'), { recursive: true });
  write('yt-dlp', `#!/bin/sh\necho "$@" > "${at('ytdlp-args')}"\n`);
  fs.chmodSync(at('yt-dlp'), 0o755);

  await resetTemporaryData();

  await test('resetTemporaryData: wipes caches, cookies, thumbnails and partial downloads', () => {
    for (const rel of WIPE) assert.equal(fs.existsSync(at(rel)), false, `expected wiped: ${rel}`);
    assert.equal(fs.existsSync(at('thumbnails')), false, 'thumbnail folder removed');
  });

  await test('resetTemporaryData: keeps videos, accounts, settings, folders and tools', () => {
    for (const rel of KEEP) assert.equal(fs.existsSync(at(rel)), true, `expected kept: ${rel}`);
    assert.equal(fs.existsSync(at('yt-dlp')), true, 'yt-dlp binary kept');
    assert.equal(fs.existsSync(at('media/Empty')), true, 'empty folders are the user\'s layout');
  });

  await test('resetTemporaryData: clears yt-dlp\'s own cache', () => {
    assert.equal(fs.readFileSync(at('ytdlp-args'), 'utf8').trim(), '--rm-cache-dir');
  });

  await test('resetTemporaryData: a second run on an already-clean server is fine', async () => {
    await resetTemporaryData();
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${passed} passed`);
})();
