// The safe zone of a vertical picture: the rectangle where text, labels and graphics stay visible on the platforms the piece goes
// to, and the one rule that keeps them there. Short-form vertical platforms draw their own interface (names, captions, buttons,
// progress bar) over the top, bottom and sides of the picture; a label under it is hard to see or hidden. The picture itself keeps
// filling the whole frame: nothing here scales, crops or letterboxes it (the person's correction, Dec 9 2026: "it doesnt mean shrink the video to fit
// within that").
//
// The zone comes from the person's safe_zone rows (things, kind safe_zone: one per platform and placement, each with its sources;
// `all-vertical-platforms` is the strictest edge of every row, the zone when the piece names no platforms). An edit carries it as
// `safe_zone: {x0, x1, y0, y1, frame: {width, height}, rows: [thing ids]}` in the pixels of `frame` (the rows' own rect_px at
// 1080x1920); a render at another size scales it. Nothing here holds a platform's numbers.

/** The edit's safe zone in this render's pixels, or null when the edit names none. Refuses a zone that is not a rectangle inside its frame. */
export function zoneOf(edl, width, height) {
  const zone = edl?.safe_zone;
  if (zone === undefined || zone === null) return null;
  const frame = zone.frame ?? { width, height };
  const numbers = [zone.x0, zone.x1, zone.y0, zone.y1, frame.width, frame.height];
  if (!numbers.every(Number.isFinite)) throw new Error('[video.compose] safe_zone needs numbers x0, x1, y0, y1 and frame {width, height}');
  if (!(zone.x0 >= 0 && zone.x0 < zone.x1 && zone.x1 <= frame.width && zone.y0 >= 0 && zone.y0 < zone.y1 && zone.y1 <= frame.height)) {
    throw new Error(`[video.compose] safe_zone [${zone.x0},${zone.y0},${zone.x1},${zone.y1}] is not a rectangle inside its ${frame.width}x${frame.height} frame`);
  }
  const sx = width / frame.width, sy = height / frame.height;
  return { x0: Math.ceil(zone.x0 * sx), x1: Math.floor(zone.x1 * sx), y0: Math.ceil(zone.y0 * sy), y1: Math.floor(zone.y1 * sy) };
}

/** What in the edit lays text or graphics over the picture: [{what, index}]. These are what the safe zone places. */
export function textAndGraphics(edl) {
  const laid = [];
  (Array.isArray(edl?.text_overlays) ? edl.text_overlays : []).forEach((o, index) => { if (o && typeof o.text === 'string' && o.text.trim()) laid.push({ what: 'text_overlays', index }); });
  (Array.isArray(edl?.image_overlays) ? edl.image_overlays : []).forEach((o, index) => { if (o && (typeof o.image_ref === 'string' || typeof o.image_path === 'string')) laid.push({ what: 'image_overlays', index }); });
  (Array.isArray(edl?.spine?.segments) ? edl.spine.segments : []).forEach((s, index) => { if (s?.label?.text) laid.push({ what: 'spine.segments label', index }); });
  return laid;
}

/** The zone this render places text and graphics in: the edit's own, or a refusal when a picture taller than wide lays text or
 * graphics with no zone named (where the platforms' interface sits is then unknown, so nothing can be placed clear of it). */
export function placementZone(edl, width, height) {
  const zone = zoneOf(edl, width, height);
  if (zone || height <= width) return zone;
  const laid = textAndGraphics(edl);
  if (laid.length === 0) return null;
  throw new Error(`[video.compose] a ${width}x${height} picture lays text or graphics (${laid.slice(0, 4).map((l) => `${l.what}[${l.index}]`).join(', ')}) `
    + 'and names no safe_zone: give the edit safe_zone {x0, x1, y0, y1, frame, rows} from the safe_zone rows of the platforms the piece goes to '
    + "(things, kind safe_zone; 'all-vertical-platforms' when it names none), so they are placed clear of the platforms' interface");
}

/** An ffmpeg position expression held inside [low, high - size]: `size` is the expression's own width or height (w, h, text_w,
 * text_h), so a box of any size, at a number, an expression or a moving track, keeps its whole self inside the zone. Commas are
 * escaped for a filter graph. */
export function heldInside(position, low, high, size) {
  return `clip(${position}\\,${low}\\,${high}-${size})`;
}
