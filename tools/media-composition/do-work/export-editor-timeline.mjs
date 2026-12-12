/**
 * file: tools/media-composition/do-work/export-editor-timeline.mjs
 *
 * PURPOSE: Write an edit (the EDL contract) as a timeline file a person's editor reads, so they can finish the edit there.
 * `xmeml` (default) is a Final Cut Pro 7 XML that Premiere Pro, DaVinci Resolve and Final Cut import (export-xmeml.mjs's
 * translation); `otio` is OpenTimelineIO and `edl_json` is the edit's cut list as plain JSON (export-edit-list.mjs's). The
 * edit comes as JSON (--edl) or as a file (--edit), whose relative sources are read from --root. Each export is written to
 * one file for the caller to keep when a person asks; nothing is kept here.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. Sources are named as the person's editor will find them for xmeml (absolute paths on their computer); nothing here
 *    opens a source, so the timeline can be made where the recordings are not.
 * 2. `otio` and `edl_json` write a source's name and identity, and its path only with --with-paths. `otio` also writes each
 *    layer (overlays, narration, music) it can place; a layer whose length only a probe gives needs --source-metadata.
 * 3. What the file keeps and what it could not carry are returned (`retained`, `limitations`), never hidden.
 *
 * Usage: node export-editor-timeline.mjs (--edl JSON | --edit FILE.json [--root DIR]) --title TEXT --output FILE
 *          [--format xmeml|otio|edl_json] [--with-paths true] [--source-metadata JSON]
 * Output (stdout, JSON, last line): { result: { format, sequence, retained, limitations, bytes } }
 */
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withAbsoluteSources } from './edit-cuts.mjs';
import { EDIT_LIST_FORMATS, exportEditList } from './export-edit-list.mjs';
import { exportXmeml } from './export-xmeml.mjs';
import { probeLayerLengths } from './probe-layer-lengths.mjs';

const USAGE = 'usage: export-editor-timeline.mjs (--edl JSON | --edit FILE.json [--root DIR]) --title TEXT --output FILE [--format xmeml|otio|edl_json] [--with-paths true] [--source-metadata JSON]';

/** The file's text and what it holds, for one format. */
export function exportTimeline({ format = 'xmeml', title, edl, sourceMetadata = {}, withPaths = false }) {
  if (format === 'xmeml') {
    const { xml, support } = exportXmeml({ title, edl, sourceMetadata });
    return { text: xml, result: { format, sequence: support.sequence, retained: support.retained, limitations: support.limitations } };
  }
  const { text, support } = exportEditList({ title, edl, format, withPaths, sourceMetadata });
  const kept = support.layers ?? { music: 0, narration: 0, overlays: 0 };
  const retained = ['source-cuts', 'cut-times', ...(kept.overlays ? ['overlay-placements'] : []), ...(kept.narration ? ['narration-placements'] : []), ...(kept.music ? ['music-track'] : [])];
  return { text, result: { format, sequence: { duration_frames: support.frames, seconds: support.seconds, cuts: support.cuts }, retained, limitations: support.limitations } };
}

if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  const args = new Map();
  for (let at = 2; at < process.argv.length; at += 2) args.set(process.argv[at].replace(/^--/, ''), process.argv[at + 1]);
  try {
    const output = args.get('output');
    if (!(args.get('edl') || args.get('edit')) || !output) throw new Error(USAGE);
    const parse = (name, fallback) => {
      if (!args.get(name)) return fallback;
      try { return JSON.parse(args.get(name)); } catch { throw new Error(`--${name} is not JSON.`); }
    };
    const format = args.get('format') ?? 'xmeml';
    if (format !== 'xmeml' && !EDIT_LIST_FORMATS.includes(format)) throw new Error(`Use one of the formats xmeml, ${EDIT_LIST_FORMATS.join(', ')}.`);
    let edl = parse('edl');
    if (args.get('edit')) {
      const editFile = resolve(args.get('edit'));
      edl = withAbsoluteSources(JSON.parse(readFileSync(editFile, 'utf8')), resolve(args.get('root') ?? dirname(editFile)));
    }
    // a layer the edit places without saying how long it plays is probed from its file (this computer's, or a small one Files holds by identity);
    // lengths the caller hands in with --source-metadata win
    // The Files reader is the player's own (files-road.mjs); it is looked for by a path built at run time, so this tool does not carry the player
    // in its package: where the player is not beside it (a container run), a layer held only in Files stays unplaced and the export says so.
    const filesRoad = new URL('../../play-an-edit-from-its-recipe/do-work/files-road.mjs', import.meta.url).href;
    const readSmall = await import(filesRoad).then(module => module.readSmall, () => undefined);
    const sourceMetadata = { ...probeLayerLengths(edl, { readSmall }), ...parse('source-metadata', {}) };
    const { text, result } = exportTimeline({ format, title: args.get('title') ?? 'Edit', edl, sourceMetadata, withPaths: args.get('with-paths') === 'true' });
    writeFileSync(output, text);
    process.stdout.write(`${JSON.stringify({ result: { ...result, bytes: statSync(output).size } })}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
