import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { openAsBlob } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const CATBOX_MAX_BYTES = 198 * 1024 * 1024;

async function checkAccount(username) {
  const endpoint = `https://www.tiktok.com/api-live/user/room/?aid=1988&sourceType=54&uniqueId=${encodeURIComponent(username)}`;
  const res = await fetch(endpoint, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      Referer: `https://www.tiktok.com/@${encodeURIComponent(username)}/live`,
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return null;
  const json = await res.json();
  const user = json.data?.user;
  const liveRoom = json.data?.liveRoom;
  if (!user?.uniqueId || liveRoom?.status !== 2) return null;

  const raw = liveRoom?.streamData?.pull_data?.stream_data;
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  return {
    uniqueId: user.uniqueId,
    title: liveRoom?.title || `TikTok LIVE - @${user.uniqueId}`,
    streams: parsed.data || {},
  };
}

function pickUrl(streams, preferred) {
  const order = [preferred, 'origin', 'uhd', 'hd', 'sd', 'ld'];
  for (const q of order) {
    const main = streams?.[q]?.main;
    if (main?.flv) return main.flv;
    if (main?.hls) return main.hls;
  }
  return null;
}

function recordStream(streamUrl, outFile, maxSeconds) {
  return new Promise((resolve) => {
    const args = [
      '-y',
      '-loglevel',
      'error',
      '-user_agent',
      USER_AGENT,
      '-headers',
      'Referer: https://www.tiktok.com/\r\n',
      '-rw_timeout',
      '15000000',
      '-t',
      String(maxSeconds),
      '-fs',
      String(CATBOX_MAX_BYTES),
      '-i',
      streamUrl,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      outFile,
    ];
    const proc = spawn('ffmpeg', args, { stdio: 'inherit' });
    proc.on('close', (code) => resolve(code === 0));
    proc.on('error', () => resolve(false));
  });
}

async function uploadToCatbox(filePath, fileName, targetUrl, userhash) {
  const blob = await openAsBlob(filePath, { type: 'video/mp4' });
  const form = new FormData();
  form.append('reqtype', 'fileupload');
  if (userhash) {
    form.append('userhash', userhash);
  }
  form.append('fileToUpload', blob, fileName);

  const res = await fetch(targetUrl, {
    method: 'POST',
    body: form,
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(120000),
  });
  const text = (await res.text()).trim();
  if (!res.ok || !/^https:\/\/(files\.catbox\.moe|catbox\.moe)\/.+$/.test(text)) {
    throw new Error(`Catbox upload failed (${res.status}): ${text}`);
  }
  return text;
}

async function uploadToPomf(filePath, fileName) {
  const blob = await openAsBlob(filePath, { type: 'video/mp4' });
  const form = new FormData();
  form.append('files[]', blob, fileName);
  const res = await fetch('https://pomf.lain.la/upload.php', {
    method: 'POST',
    body: form,
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(150000),
  });
  const json = await res.json();
  const url = json?.files?.[0]?.url;
  if (!res.ok || !json?.success || !url) {
    throw new Error(`Pomf upload failed (${res.status})`);
  }
  return url;
}

async function uploadToQuax(filePath, fileName) {
  const blob = await openAsBlob(filePath, { type: 'video/mp4' });
  const form = new FormData();
  form.append('files[]', blob, fileName);
  form.append('expiry', '-1');
  const res = await fetch('https://qu.ax/upload.php', {
    method: 'POST',
    body: form,
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(150000),
  });
  const json = await res.json();
  const url = json?.files?.[0]?.url;
  if (!res.ok || !json?.success || !url) {
    throw new Error(`Qu.ax upload failed (${res.status})`);
  }
  return url;
}

async function uploadWithFailover(filePath, fileName, relayListRaw, userhash) {
  const relays = String(relayListRaw || '')
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const targets = [...relays, 'https://catbox.moe/user/api.php'];

  for (const target of targets) {
    try {
      return await uploadToCatbox(filePath, fileName, target, userhash);
    } catch (err) {
      console.warn(`Catbox attempt (${target}) failed:`, err instanceof Error ? err.message : err);
    }
  }

  try {
    return await uploadToPomf(filePath, fileName);
  } catch (err) {
    console.warn('Pomf fallback failed:', err instanceof Error ? err.message : err);
  }

  return await uploadToQuax(filePath, fileName);
}

async function main() {
  const rawConfig = await fs.readFile('watchlist.json', 'utf8');
  const config = JSON.parse(rawConfig);
  const accounts = (config.accounts || []).filter((a) => a.autoRecord !== false);
  const maxSeconds = Math.max(60, Math.min(10800, Number(config.maxDurationMinutes || 45) * 60));
  const uploadTarget = process.env.CATBOX_RELAY_URL || config.catboxRelayUrl || '';
  const userhash = process.env.CATBOX_USERHASH || config.catboxUserhash || '';

  let existingLinks = [];
  try {
    existingLinks = JSON.parse(await fs.readFile('archive-links.json', 'utf8'));
    if (!Array.isArray(existingLinks)) existingLinks = [];
  } catch {
    existingLinks = [];
  }

  for (const acc of accounts) {
    const username = String(acc.username || '').replace(/^@/, '').trim();
    if (!username) continue;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `tiktok_${username}_${stamp}.mp4`;
    const tmpPath = path.join('/tmp', fileName);

    try {
      console.log(`Checking @${username}...`);
      const live = await checkAccount(username);
      if (!live) {
        console.log(`@${username} is offline.`);
        continue;
      }
      const streamUrl = pickUrl(live.streams, acc.preferredQuality || config.defaultQuality || 'origin');
      if (!streamUrl) continue;

      console.log(`Recording @${username} (${live.title}) -> ${tmpPath}`);
      await recordStream(streamUrl, tmpPath, maxSeconds);
      const stat = await fs.stat(tmpPath).catch(() => null);
      if (!stat || stat.size <= 1024) continue;

      console.log(`Uploading ${fileName} (${stat.size} bytes) with cloud failover...`);
      const catboxUrl = await uploadWithFailover(tmpPath, fileName, uploadTarget, userhash);
      console.log(`Uploaded -> ${catboxUrl}`);

      existingLinks.unshift({
        id: crypto.randomUUID(),
        username,
        title: live.title,
        catboxUrl,
        fileSizeBytes: stat.size,
        recordedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error(`Error for @${username}:`, err instanceof Error ? err.message : err);
    } finally {
      await fs.unlink(tmpPath).catch(() => {});
    }
  }

  await fs.writeFile('archive-links.json', JSON.stringify(existingLinks.slice(0, 500), null, 2));
}

main();
