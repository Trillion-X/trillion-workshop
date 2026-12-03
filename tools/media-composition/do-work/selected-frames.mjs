import { spawn } from 'node:child_process';
import { once } from 'node:events';

const formats = new Set(['rgb24', 'rgb48le']);
const mostOutputs = 8;
const mostFrameBytes = 128 * 1024 * 1024;

function windowsFor(requests, maxWindowMilliseconds) {
  const ordered = requests.map((request, index) => {
    const { at, filters = [], pixelFormat = 'rgb24' } = request;
    if (!Number.isFinite(at) || at < 0 || !formats.has(pixelFormat) || !Array.isArray(filters)) {
      throw new TypeError('A frame needs a nonnegative time, RGB format, and a list of picture filters.');
    }
    return { at: Math.round(Number(at.toFixed(3)) * 1000), filters, pixelFormat, index };
  }).sort((a, b) => a.at - b.at);
  const windows = [];
  for (const frame of ordered) {
    const last = windows.at(-1);
    if (last && last.length < mostOutputs && frame.at - last[0].at <= maxWindowMilliseconds) {
      last.push(frame);
    } else {
      windows.push([frame]);
    }
  }
  return windows;
}

const seconds = milliseconds => (milliseconds / 1000).toFixed(3);

async function gather(source, frames, executable) {
  const start = frames[0].at;
  const labels = frames.map((_, index) => `[frame${index}]`);
  const split = frames.length === 1 ? '' : `[0:v:0]split=${frames.length}${labels.join('')};`;
  const selects = frames.map(({ at, filters }, index) => {
    const input = split ? labels[index] : '[0:v:0]';
    return `${input}${[`trim=start=${seconds(at - start)}`, ...filters].join(',')}[pick${index}]`;
  });
  const outputs = frames.flatMap(({ pixelFormat }, index) => [
    '-map', `[pick${index}]`, '-frames:v', '1', '-pix_fmt', pixelFormat, '-fps_mode', 'passthrough',
    '-threads', '1', '-f', 'rawvideo', `pipe:${index + 3}`,
  ]);
  const child = spawn(executable, [
    '-nostdin', '-v', 'error', '-ss', seconds(start), '-i', source, '-filter_complex_threads', '1',
    '-filter_complex', split + selects.join(';'), ...outputs,
  ], { stdio: ['ignore', 'ignore', 'pipe', ...frames.map(() => 'pipe')] });
  const collected = frames.map(() => []);
  const counts = frames.map(() => 0);
  let detail = '';
  let oversized = false;
  child.stderr.setEncoding('utf8').on('data', chunk => { detail = (detail + chunk).slice(-2048); });
  for (let index = 0; index < frames.length; index++) {
    child.stdio[index + 3].on('data', chunk => {
      counts[index] += chunk.length;
      if (counts[index] > mostFrameBytes) {
        oversized = true;
        child.kill();
      } else {
        collected[index].push(chunk);
      }
    });
  }
  const [exit] = await once(child, 'close');
  if (oversized || exit !== 0 || counts.some(count => count === 0)) {
    const why = oversized ? 'a frame exceeded 128 MiB' : detail.replaceAll(source, 'the source').trim() || 'a requested frame did not arrive';
    throw new Error(`Picture selection at ${seconds(start)} s failed: ${why}`);
  }
  return collected.map((parts, index) => Buffer.concat(parts, counts[index]));
}

/** Read selected pictures in the caller's order. Nearby times share one seek and decoder; each output keeps its own pointwise
 * filter chain. A window stays short even when the next requested time is minutes away. Its first picture uses the same rounded
 * input seek as an individual grab and each branch trims at its requested offset, without rounding to an assumed frame rate. */
export async function selectedFrames(source, requests, { maxWindowSeconds = 0.35, maxWindowsAtOnce = 1, executable = 'ffmpeg' } = {}) {
  if (!Number.isFinite(maxWindowSeconds) || maxWindowSeconds < 0) {
    throw new TypeError('The largest frame selection window must be a nonnegative number of seconds.');
  }
  if (!Number.isSafeInteger(maxWindowsAtOnce) || maxWindowsAtOnce < 1) {
    throw new TypeError('The number of concurrent frame selection windows must be a positive integer.');
  }
  const windows = windowsFor(requests, Math.round(maxWindowSeconds * 1000));
  const selected = new Array(requests.length);
  for (let first = 0; first < windows.length; first += maxWindowsAtOnce) {
    await Promise.all(windows.slice(first, first + maxWindowsAtOnce).map(async window => {
      const pictures = await gather(source, window, executable);
      window.forEach(({ index }, at) => { selected[index] = pictures[at]; });
    }));
  }
  return selected;
}
