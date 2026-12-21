import { spawn } from 'node:child_process';

export function isRtspUrl(url) {
  return /^rtsps?:\/\//i.test(String(url || '').trim());
}

function sendJson(res, status, data) {
  if (res.headersSent) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function createRtspManager({
  spawnImpl = spawn,
  ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg',
  maxStreams = 8,
  snapshotCacheMs = 2000,
  snapshotTimeoutMs = 10_000,
  streamStartTimeoutMs = 15_000,
} = {}) {
  const active = new Set();
  const snapshotCache = new Map();
  const snapshotInFlight = new Map();

  function killProc(proc) {
    if (!proc) return;
    if (proc.exitCode !== null || proc.signalCode !== null) {
      active.delete(proc);
      return;
    }
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    const killer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 2000);
    killer.unref?.();
    proc.once('close', () => {
      clearTimeout(killer);
      active.delete(proc);
    });
  }

  function trackProc(proc) {
    active.add(proc);
    proc.once('close', () => active.delete(proc));
    proc.once('error', () => active.delete(proc));
    return proc;
  }

  function capStderr(proc, limit = 1024) {
    let text = '';
    proc.stderr?.on('data', (chunk) => {
      if (text.length < limit) {
        text += chunk.toString('utf8').slice(0, limit - text.length);
      }
    });
    return () => text.trim();
  }

  function streamMjpeg(rtspUrl, clientRes) {
    const url = String(rtspUrl || '').trim();
    if (!isRtspUrl(url)) {
      sendJson(clientRes, 400, { error: 'Invalid RTSP camera URL' });
      return Promise.resolve();
    }
    if (active.size >= maxStreams) {
      sendJson(clientRes, 503, { error: 'Too many active RTSP streams' });
      return Promise.resolve();
    }

    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-rtsp_transport', 'tcp',
      '-fflags', 'nobuffer',
      '-flags', 'low_delay',
      '-i', url,
      '-an',
      '-vf', "scale='min(1280,iw)':-2",
      '-r', '10',
      '-q:v', '5',
      '-f', 'mpjpeg',
      '-boundary_tag', 'frame',
      'pipe:1',
    ];

    return new Promise((resolve) => {
      let finished = false;
      let started = false;
      let startTimer = null;
      let proc;

      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(startTimer);
        resolve();
      };

      try {
        proc = spawnImpl(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        if (err?.code === 'ENOENT') {
          sendJson(clientRes, 503, { error: 'RTSP streaming requires ffmpeg (included in the Docker image)' });
        } else {
          sendJson(clientRes, 502, { error: `Failed to start RTSP stream: ${err.message}` });
        }
        finish();
        return;
      }

      trackProc(proc);
      const getStderr = capStderr(proc);

      const onClientClose = () => {
        killProc(proc);
        finish();
      };
      clientRes.once('close', onClientClose);

      startTimer = setTimeout(() => {
        if (!started && !finished) {
          killProc(proc);
          sendJson(clientRes, 504, { error: 'RTSP camera stream timed out' });
          finish();
        }
      }, streamStartTimeoutMs);
      startTimer.unref?.();

      proc.once('error', (err) => {
        clearTimeout(startTimer);
        clientRes.removeListener('close', onClientClose);
        if (!started) {
          if (err?.code === 'ENOENT') {
            sendJson(clientRes, 503, { error: 'RTSP streaming requires ffmpeg (included in the Docker image)' });
          } else {
            sendJson(clientRes, 502, { error: `RTSP stream error: ${err.message}` });
          }
        } else if (!clientRes.writableEnded) {
          try { clientRes.end(); } catch { /* ignore */ }
        }
        finish();
      });

      proc.stdout?.once('data', (firstChunk) => {
        if (finished || clientRes.destroyed) {
          killProc(proc);
          finish();
          return;
        }
        started = true;
        clearTimeout(startTimer);
        clientRes.writeHead(200, {
          'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
          'Cache-Control': 'no-store',
          Connection: 'close',
        });
        clientRes.write(firstChunk);
        proc.stdout.pipe(clientRes);
      });

      proc.once('close', (code) => {
        clearTimeout(startTimer);
        clientRes.removeListener('close', onClientClose);
        if (!started && !finished) {
          const detail = getStderr();
          sendJson(clientRes, 502, {
            error: detail ? `RTSP camera error: ${detail}` : `RTSP stream exited with code ${code ?? 'unknown'}`,
          });
        } else if (!clientRes.writableEnded) {
          try { clientRes.end(); } catch { /* ignore */ }
        }
        finish();
      });
    });
  }

  function snapshot(rtspUrl) {
    const url = String(rtspUrl || '').trim();
    if (!isRtspUrl(url)) {
      return Promise.reject(new Error('Invalid RTSP camera URL'));
    }

    const cached = snapshotCache.get(url);
    if (cached && Date.now() - cached.at < snapshotCacheMs) {
      return Promise.resolve(cached.jpeg);
    }

    const existing = snapshotInFlight.get(url);
    if (existing) return existing;

    const task = new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let proc;
      const chunks = [];

      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      try {
        const args = [
          '-hide_banner',
          '-loglevel', 'error',
          '-rtsp_transport', 'tcp',
          '-i', url,
          '-frames:v', '1',
          '-q:v', '3',
          '-f', 'image2pipe',
          '-vcodec', 'mjpeg',
          'pipe:1',
        ];
        proc = spawnImpl(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        if (err?.code === 'ENOENT') {
          fail(new Error('RTSP snapshots require ffmpeg (included in the Docker image)'));
        } else {
          fail(new Error(`Failed to capture RTSP snapshot: ${err.message}`));
        }
        return;
      }

      trackProc(proc);
      const getStderr = capStderr(proc);

      timer = setTimeout(() => {
        if (!settled) {
          killProc(proc);
          fail(new Error('RTSP snapshot timed out'));
        }
      }, snapshotTimeoutMs);
      timer.unref?.();

      proc.stdout?.on('data', (chunk) => chunks.push(chunk));

      proc.once('error', (err) => {
        killProc(proc);
        if (err?.code === 'ENOENT') {
          fail(new Error('RTSP snapshots require ffmpeg (included in the Docker image)'));
        } else {
          fail(new Error(`RTSP snapshot error: ${err.message}`));
        }
      });

      proc.once('close', (code) => {
        if (settled) return;
        clearTimeout(timer);
        const jpeg = Buffer.concat(chunks);
        if (code === 0 && jpeg.length > 0) {
          settled = true;
          snapshotCache.set(url, { at: Date.now(), jpeg });
          resolve(jpeg);
          return;
        }
        const detail = getStderr();
        fail(new Error(detail ? `RTSP snapshot failed: ${detail}` : `RTSP camera sent no image (exit ${code ?? 'unknown'})`));
      });
    }).finally(() => {
      snapshotInFlight.delete(url);
    });

    snapshotInFlight.set(url, task);
    return task;
  }

  function dispose() {
    for (const proc of [...active]) {
      killProc(proc);
    }
    active.clear();
    snapshotCache.clear();
    snapshotInFlight.clear();
  }

  return {
    streamMjpeg,
    snapshot,
    dispose,
    activeCount: () => active.size,
  };
}
