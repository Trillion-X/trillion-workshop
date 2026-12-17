// tools/look-at-screen/do-work/mask-secrets-in-a-picture.js
//
// Masks secrets in pictures before any model sees them: reads each picture's text lines with Apple Vision, paints every
// line that matches one of the person's secret patterns solid, and writes the picture back in place. Run by
// /usr/bin/osascript -l JavaScript (every Mac has it; no developer tools), one process for all the pictures of a look.
//
//   osascript -l JavaScript mask-secrets-in-a-picture.js REQUEST.json
//   osascript -l JavaScript mask-secrets-in-a-picture.js serve      (one REQUEST per line of standard input, one answer per line)
//   REQUEST: { pictures: [path], patterns: [regex], level: "fast" | "accurate", pad }
//   answers: { masked: [{ picture, boxes: [{ x, y, width, height }], ms }] }
//
// Invariants:
// - Fails closed: a picture that cannot be decoded or drawn, or a pattern that does not compile, ends the program with an
//   error, so the caller returns no picture rather than an unmasked one.
// - A picture with no secret line is left byte for byte as it was: it is neither redrawn nor written again.
// - The whole line holding a match is painted, not only the match, so a secret the reader split or misread in part is
//   still covered by its line.
// - A decoded PNG is often non-premultiplied RGBA, which AppKit gives no drawing context for (every fill would silently do
//   nothing), so each picture is copied once into a premultiplied 8-bit RGBA bitmap before it is painted.
ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('Vision');

const isNil = value => value === null || value === undefined || (typeof value.isNil === 'function' && value.isNil());
const now = () => $.NSDate.date.timeIntervalSince1970 * 1000;
const fail = message => { throw new Error(message); };
// The person's patterns are written for the Mac's regular expressions, which take a leading (?i); JavaScript takes a flag.
const compile = pattern => {
  try { return pattern.startsWith('(?i)') ? new RegExp(pattern.slice(4), 'i') : new RegExp(pattern); }
  catch (error) { return fail('secret pattern does not compile: ' + pattern); }
};

function drawable(rep) {
  const width = Number(rep.pixelsWide), height = Number(rep.pixelsHigh);
  const canvas = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, width, height, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  const context = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(canvas);
  if (isNil(context)) fail('no drawing context for a ' + width + 'x' + height + ' picture');
  return { canvas, context, width, height };
}

function maskOne(path, patterns, level, pad) {
  const started = now();
  const rep = $.NSBitmapImageRep.imageRepWithData($.NSData.dataWithContentsOfFile(path));
  if (isNil(rep) || isNil(rep.CGImage)) fail('could not decode ' + path);
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = level === 'accurate' ? $.VNRequestTextRecognitionLevelAccurate : $.VNRequestTextRecognitionLevelFast;
  request.usesLanguageCorrection = false;
  const handler = $.VNImageRequestHandler.alloc.initWithCGImageOptions(rep.CGImage, $({}));
  if (!handler.performRequestsError($([request]), Ref())) fail('Vision could not read ' + path);
  const width = Number(rep.pixelsWide), height = Number(rep.pixelsHigh);
  const boxes = [];
  const results = request.results;
  for (let index = 0; index < Number(results.count); index += 1) {
    const observation = results.objectAtIndex(index);
    const candidate = observation.topCandidates(1).firstObject;
    if (isNil(candidate) || !patterns.some(pattern => pattern.test(candidate.string.js))) continue;
    const box = observation.boundingBox;
    boxes.push({ x: Math.max(0, box.origin.x * width - pad), y: Math.max(0, box.origin.y * height - pad),
      width: box.size.width * width + 2 * pad, height: box.size.height * height + 2 * pad });
  }
  // A picture with no secret line holds nothing to paint, so it is left exactly as it was (no redraw, no new PNG).
  if (!boxes.length) return { picture: path, boxes: [], ms: Math.round(now() - started) };
  const { canvas, context } = drawable(rep);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext(context);
  rep.drawInRect($.NSMakeRect(0, 0, width, height));
  $.NSColor.blackColor.setFill;
  for (const box of boxes) $.NSRectFill($.NSMakeRect(box.x, box.y, box.width, box.height));
  $.NSGraphicsContext.restoreGraphicsState;
  const png = canvas.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  if (isNil(png) || !png.writeToFileAtomically(path, true)) fail('could not write ' + path);
  // Boxes are said from the top left, as the picture's other users point at it.
  return { picture: path, boxes: boxes.map(box => ({ x: Math.round(box.x), y: Math.round(height - box.y - box.height), width: Math.round(box.width), height: Math.round(box.height) })), ms: Math.round(now() - started) };
}

function answerTo(request) {
  const patterns = (request.patterns || []).map(compile);
  if (!patterns.length) fail('no secret patterns were given, so nothing could be masked');
  return { masked: request.pictures.map(path => maskOne(path, patterns, request.level, request.pad ?? 2)) };
}

const say = (handle, text) => handle.writeData($(text).dataUsingEncoding($.NSUTF8StringEncoding));

// `serve`: one long-lived masker answers one REQUEST per line of standard input with one JSON line, until the input
// ends, so Vision's text reader is loaded once and every later picture pays only its reading and painting (the same
// shape as tools/drive-the-screen/read-data/screen-driver.js serve). A request that fails is that line's { error },
// which the caller turns into no picture.
function serve() {
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  let pending = '';
  for (;;) {
    const data = input.availableData;
    if (isNil(data) || Number(data.length) === 0) break;
    pending += $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (!line) continue;
      let answer;
      try { answer = answerTo(JSON.parse(line)); } catch (error) { answer = { error: String(error.message || error) }; }
      say(output, JSON.stringify(answer) + '\n');
    }
  }
}

function run(argv) {
  if (argv[0] === 'serve') { serve(); return ''; }
  return JSON.stringify(answerTo(JSON.parse($.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null).js)));
}
