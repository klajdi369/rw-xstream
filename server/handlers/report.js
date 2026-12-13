import { randomBytes } from 'node:crypto';
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { send } from '../utils.js';

// Playback debug reports sent from the settings screen, so a TV's report can
// be read on the server instead of copied off the TV. Write-only over HTTP:
// nothing here serves reports back. Saved as text files in REPORTS_DIR (a
// mounted volume in Docker); without a writable directory they go to the log.
const REPORTS_DIR = process.env.REPORTS_DIR || '/data/reports';
const MAX_BYTES = 64 * 1024;
const KEEP_FILES = 200;
const PER_IP = { limit: 6, windowMs: 10 * 60 * 1000 };
const GLOBAL = { limit: 60, windowMs: 60 * 60 * 1000 };

const recent = new Map(); // ip -> timestamps
let recentAll = [];

function allow(ip, now) {
  recentAll = recentAll.filter((t) => now - t < GLOBAL.windowMs);
  const mine = (recent.get(ip) || []).filter((t) => now - t < PER_IP.windowMs);
  if (mine.length >= PER_IP.limit || recentAll.length >= GLOBAL.limit) {
    recent.set(ip, mine);
    return false;
  }
  mine.push(now);
  recentAll.push(now);
  recent.set(ip, mine);
  if (recent.size > 1000) {
    for (const [key, times] of recent) if (!times.some((t) => now - t < PER_IP.windowMs)) recent.delete(key);
  }
  return true;
}

// Reports aren't meant to hold stream logins, but a message that quotes a
// URL could: strip anything shaped like one before it touches the disk.
export function redactReport(text) {
  return text
    .replace(/[^\S\n\t ]|[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/(\/(?:live|movie|series|timeshift)\/)[^/\s]+\/[^/\s]+\//gi, '$1[user]/[pass]/')
    .replace(/([?&](?:username|password|user|pass|token|key|cookie)=)[^&\s]*/gi, '$1[redacted]')
    .replace(/([?&]url=)[^&\s]*/gi, '$1[url]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[login]@');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        // Stop reading; the connection is closed once the 413 has gone out.
        req.removeAllListeners('data');
        req.pause();
        reject(Object.assign(new Error('too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function prune() {
  const files = (await readdir(REPORTS_DIR)).filter((f) => f.endsWith('.txt')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP_FILES))) {
    await unlink(path.join(REPORTS_DIR, f)).catch(() => {});
  }
}

export async function handleReport(req, res) {
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  if (!allow(ip, now)) {
    send(res, 429, 'text/plain; charset=utf-8', 'Too many reports, try again later.');
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    res.on('finish', () => req.destroy());
    res.setHeader('Connection', 'close');
    send(res, err.status || 400, 'text/plain; charset=utf-8', err.status === 413 ? 'Report too large.' : 'Bad Request');
    return;
  }
  const text = redactReport(body).trim();
  if (!text) {
    send(res, 400, 'text/plain; charset=utf-8', 'Empty report.');
    return;
  }

  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  const id = `${stamp}-${randomBytes(3).toString('hex')}`;
  const header = `Report ${id}\nReceived ${new Date(now).toISOString()} from ${ip}\n\n`;
  try {
    await mkdir(REPORTS_DIR, { recursive: true });
    await writeFile(path.join(REPORTS_DIR, `${id}.txt`), header + text + '\n', { mode: 0o640 });
    await prune();
    console.log(`[REPORT] saved ${id} (${text.length} chars) from ${ip}`);
  } catch (err) {
    console.log(`[REPORT] ${id} from ${ip} (could not save: ${err.code || err.message})\n${text}\n[REPORT] end ${id}`);
  }
  send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ id }));
}
