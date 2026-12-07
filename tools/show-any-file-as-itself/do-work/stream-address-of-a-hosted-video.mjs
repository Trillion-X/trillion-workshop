/**
 * show-any-file-as-itself/do-work/stream-address-of-a-hosted-video.mjs
 * Purpose
 *   The server-side addresses of a video kept on a video host (an unlisted video is one), and the cut of one preview window
 *   from them. The host keeps picture and sound as two fragmented files (no single file has both, and a fragmented file has no
 *   sample tables for preview-window.mjs), so the window is cut by ffmpeg reading each address by HTTP range from the cited
 *   second for the preview's length: only that stretch's bytes are read from the host, never the whole video. The cut is a
 *   small MP4 of those seconds that the site keeps keyed by the video's id and window; the site's own address answers its
 *   bytes (serve-a-preview-window.mjs), so a visitor without access is never given the video's id or the host's address.
 * Use
 *   const resolve = streamResolver({ run });                              // run: (args) => stdout text; the program is yt-dlp
 *   const { video, audio, expires_at } = await resolve(videoId);          // kept until just before it expires
 *   const mp4 = await cutWindow({ video, audio, from_s, seconds, out });  // out: a path the caller owns; ffmpeg writes it
 * Rules
 *   The id is checked against the host's own id shape before anything runs; programs are run with argument lists, never a
 *   shell. Only an https picture address and an https sound address are accepted; any other answer is refused by name and the
 *   caller shows no preview.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** The hosted video's address could not be worked out: the reason is in the message. */
export class StreamAddressRefused extends Error {}

const ID = /^[A-Za-z0-9_-]{11}$/;
const FORMAT = 'bv*[ext=mp4][protocol=https][height<=480]+ba[ext=m4a][protocol=https]';

/** Runs yt-dlp with an argument list and answers its standard output. */
export const runYtDlp = async (args, { program = 'yt-dlp', timeoutMs = 60_000 } = {}) =>
  (await execFileAsync(program, args, { timeout: timeoutMs, maxBuffer: 1 << 20 })).stdout;

/** When the address stops answering (its own `expire` parameter, seconds since 1970), or null when it names none. */
export function expiryOf(address) {
  const seconds = Number(new URL(address).searchParams.get('expire'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/**
 * `resolve(id)`: {video, audio, expires_at}. An address is kept per id until `margin_ms` before it expires (an address with no
 * expiry is asked for again each time), so one cited video's many range requests ask the host once.
 */
export function streamResolver({ run = runYtDlp, now = Date.now, margin_ms = 300_000 } = {}) {
  const kept = new Map();
  return async function resolve(id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new StreamAddressRefused('that is not a video id');
    const held = kept.get(id);
    if (held && held.expires_at - margin_ms > now()) return held;
    const out = String(await run(['-g', '-f', FORMAT, '--no-playlist', '--no-warnings', '--', `https://www.youtube.com/watch?v=${id}`])).trim().split('\n');
    if (out.length !== 2 || !out.every(line => /^https:\/\//.test(line))) throw new StreamAddressRefused('the host gave no picture address and sound address for that video');
    const answer = { video: out[0], audio: out[1], expires_at: expiryOf(out[0]) };
    if (answer.expires_at !== null) kept.set(id, answer);
    return answer;
  };
}

/** The ffmpeg arguments that cut `seconds` from `from_s` of two addresses into `out`: each input is sought by range, picture re-encoded so the first frame is the asked one. */
export function cutArguments({ video, audio, from_s, seconds, out }) {
  if (![from_s, seconds].every(n => Number.isFinite(n) && n >= 0) || seconds <= 0) throw new StreamAddressRefused('the window is not a stretch of seconds');
  if (![video, audio].every(address => /^(https:\/\/|http:\/\/127\.0\.0\.1[:/])/.test(address))) throw new StreamAddressRefused('a window is cut from addresses only');
  return ['-v', 'error', '-y', '-ss', String(from_s), '-i', video, '-ss', String(from_s), '-i', audio, '-t', String(seconds), '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', out];
}

/** Cuts the window with ffmpeg (`run(args)` runs it; the default is the program here) and answers `out`. */
export async function cutWindow({ run = args => execFileAsync('ffmpeg', args, { timeout: 120_000 }), ...window }) {
  await run(cutArguments(window));
  return window.out;
}
