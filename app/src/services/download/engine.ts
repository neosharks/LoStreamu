import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { ChildProcess } from 'child_process';
import {
  ytNetArgs, ytSpeedArgs, ytFilterArgs, ytFormatArgs, isFilteredOut, isAlreadyArchived,
  filteredOutMessage, spawnDownload, fetchThumbnail, netHint, tryClients, ytBrowserClients,
} from '../ytdlp';
import { getMinDurationSec } from '../../config';
import { fetchCookiesViaBrowser } from '../browserCookies';
import { classifyProbe, probeVideo, type ProbeVerdict } from '../media';
import { VIDEO_EXTENSIONS } from '../../config';
import type { DownloadEngine, EngineHandle, EngineHooks, EngineResult, QueueItem } from './types';

// All files yt-dlp may have written for this item: the final muxed file, any
// per-format leftovers (`base.f137.mp4`), and temp/part files (`base.mp4.part`).
function outputsFor(destAbs: string, base: string): string[] {
  let names: string[];
  try { names = fs.readdirSync(destAbs); } catch { return []; }
  return names
    .filter(n => n === base || n.startsWith(base + '.'))
    .map(n => path.join(destAbs, n));
}

// The single finished video file for this item: `<base>.<videoExt>` exactly
// (excludes per-format `base.f137.mp4` leftovers from a merge that never ran).
function finalOutput(destAbs: string, base: string): string | null {
  let best: string | null = null;
  let bestSize = -1;
  for (const abs of outputsFor(destAbs, base)) {
    const name = path.basename(abs);
    const ext = path.extname(name).toLowerCase();
    if (!VIDEO_EXTENSIONS.has(ext) || path.basename(name, ext) !== base) continue;
    let size = 0;
    try { size = fs.statSync(abs).size; } catch { continue; }
    if (size > bestSize) { bestSize = size; best = abs; }
  }
  return best;
}

// Confirm the finished file is actually a playable video (see classifyProbe).
async function verifyOutput(destAbs: string, base: string): Promise<ProbeVerdict> {
  const file = finalOutput(destAbs, base);
  if (!file) return { ok: false, reason: 'no output file (merge/remux failed)' };
  if (fs.statSync(file).size === 0) return { ok: false, reason: 'empty file' };
  try { return classifyProbe(await probeVideo(file)); }
  catch { return { ok: false, reason: 'file unreadable by ffprobe' }; }
}

// Downloads can run side by side in one folder, so a run never writes the
// folder's shared archive directly: yt-dlp gets a private copy (read for the
// "already downloaded" check, appended to on success), and only the lines this
// run added are merged back. A rejected run simply drops its copy, without
// touching entries other runs recorded meanwhile. The `.tmp` name lets
// "Clean junk files" sweep a copy left behind by a crash.
export interface RunArchive { path: string; before: string; }

export function startRunArchive(folderArchive: string, base: string): RunArchive {
  const runPath = path.join(path.dirname(folderArchive), `.downloaded.${base}.tmp`);
  let before = '';
  try { before = fs.readFileSync(folderArchive, 'utf8'); } catch { /* no archive yet */ }
  fs.writeFileSync(runPath, before);
  return { path: runPath, before };
}

export function commitRunArchive(folderArchive: string, run: RunArchive): void {
  try {
    const seen = new Set(run.before.split('\n').map(l => l.trim()).filter(Boolean));
    const added = fs.readFileSync(run.path, 'utf8').split('\n')
      .map(l => l.trim()).filter(l => l && !seen.has(l));
    if (added.length) fs.appendFileSync(folderArchive, added.join('\n') + '\n');
  } catch { /* run copy already gone — nothing to merge */ }
  discardRunArchive(run);
}

export function discardRunArchive(run: RunArchive): void {
  try { fs.rmSync(run.path, { force: true }); } catch { /* already gone */ }
}

function cleanupOutputs(destAbs: string, base: string): void {
  for (const abs of outputsFor(destAbs, base)) {
    try { fs.rmSync(abs, { force: true }); } catch { /* already gone */ }
  }
}

// Production download engine: drives yt-dlp for a single item. Knows nothing
// about the queue — it just runs, reports progress via hooks, and settles once.
export class YtDlpEngine implements DownloadEngine {
  run(item: QueueItem, hooks: EngineHooks): EngineHandle {
    let stopKind: 'cancel' | 'pause' | null = null;
    let proc: ChildProcess | null = null;

    const runOnce = (client: string | null): Promise<EngineResult> => new Promise(resolve => {
      fs.mkdirSync(item.destAbs, { recursive: true });
      // Files are saved under a random (or explicit) base name; the source title
      // is never fetched, shown or written anywhere.
      const base = item.filename || crypto.randomBytes(8).toString('hex');
      const archivePath = path.join(item.destAbs, '.downloaded.txt');
      const runArchive = startRunArchive(archivePath, base);
      // Every outcome keeps what yt-dlp recorded except a rejected (broken) file.
      const settle = (result: EngineResult, keepArchive = true) => {
        if (keepArchive) commitRunArchive(archivePath, runArchive);
        else discardRunArchive(runArchive);
        resolve(result);
      };
      const outTpl = path.join(item.destAbs, base + '.%(ext)s');
      // Read per run, so a change on the Downloads page applies to queued items
      // and to retries of items it previously skipped.
      const minSec = getMinDurationSec();

      const args = [
        '--newline', '--no-mtime', '--no-warnings', '--continue',
        '--download-archive', runArchive.path,
        ...ytNetArgs(client),
        ...ytSpeedArgs(),
        ...ytFilterArgs(item.url, minSec), // skip short videos (YouTube exempt: any length)
        '--no-playlist',
        ...ytFormatArgs(),                 // browser-safe codecs + mp4 + faststart
        '-o', outTpl,
        item.url,
      ];

      let filtered = false;
      let archived = false;
      let lastError: string | undefined;

      const child = spawnDownload(args);
      proc = child;
      child.stdout?.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n')) {
          if (!line.trim()) continue;
          if (isFilteredOut(line)) filtered = true;
          if (isAlreadyArchived(line)) archived = true;
          if (line.includes('[Merger]') || line.includes('[ffmpeg]')) { hooks.onProcessing(); continue; }
          const pct = line.match(/(\d+\.?\d*)%/);
          const spd = line.match(/at\s+([\d.]+\w+\/s)/);
          const eta = line.match(/ETA\s+(\S+)/);
          if (pct || spd || eta) {
            hooks.onProgress({
              progress: pct ? parseFloat(pct[1]) : undefined,
              speed: spd ? spd[1] : undefined,
              eta: eta ? eta[1] : undefined,
            });
          }
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        if (isFilteredOut(text)) filtered = true;
        const errLine = text.split('\n').map(l => l.trim()).filter(l => /ERROR|error/.test(l)).pop();
        if (errLine) lastError = netHint(errLine);
      });
      child.on('error', err => settle({ status: 'failed', error: err.message }, false));
      child.on('close', async code => {
        if (stopKind === 'pause') return settle({ status: 'paused' });
        if (stopKind === 'cancel') return settle({ status: 'cancelled' });
        if (filtered) return settle({ status: 'failed', error: filteredOutMessage(minSec) });
        // Completed items leave the queue, so the queue no longer catches a
        // repeat of the same URL; yt-dlp's archive does, without writing a file.
        if (archived) return settle({ status: 'failed', error: 'Already downloaded to this folder' });
        if (code !== 0) return settle({ status: 'failed', error: lastError || `yt-dlp exited with code ${code}` });
        // Exit 0 isn't proof the file plays. Verify it; a broken/incomplete file
        // is deleted and its archive entry dropped so it never lands in the library
        // as an unplayable "completed" item and a retry starts clean.
        hooks.onProcessing();
        const verdict = await verifyOutput(item.destAbs, base);
        if (!verdict.ok) {
          cleanupOutputs(item.destAbs, base);
          return settle({ status: 'failed', error: `Broken download: ${verdict.reason}. It will re-download on retry.` }, false);
        }
        settle({ status: 'completed' });
      });
    });

    const done: Promise<EngineResult> = (async () => {
      // Preparing: pull the thumbnail shown while queued.
      try {
        const thumbUrl = await fetchThumbnail(item.url);
        if (thumbUrl) hooks.onPrepared({ thumbUrl });
      } catch { /* non-fatal — the download can still proceed */ }
      if (stopKind) return { status: stopKind === 'pause' ? 'paused' : 'cancelled' };

      // Site rejected a client (TLS handshake or 403): try the next one.
      const errorOf = (r: EngineResult) => (r.status === 'failed' && !stopKind ? r.error : undefined);
      let result = await tryClients(runOnce, errorOf);
      // One age-gate retry: fetch cookies via headless browser, then re-run as
      // the clients those cookies are valid for.
      if (result.status === 'failed' && !stopKind && /410|403|age.?gate/i.test(result.error || '')) {
        try {
          await fetchCookiesViaBrowser(item.url);
          result = await tryClients(runOnce, errorOf, ytBrowserClients());
        } catch { /* keep original result */ }
      }
      return result;
    })();

    return {
      stop(kind) { stopKind = kind; try { proc?.kill('SIGTERM'); } catch { /* already gone */ } },
      done,
    };
  }
}
