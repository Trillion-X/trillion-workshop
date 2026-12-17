// tools/look-at-screen/do-work/mask-secrets-in-a-picture.js
//
// Masks secrets in pictures before any model sees them: reads each picture's text lines with Apple Vision, paints every
// line that matches one of the person's secret patterns solid, and writes the picture back in place. Run by
// /usr/bin/osascript -l JavaScript (every Mac has it; no developer tools), one process for all the pictures of a look.
//
//   osascript -l JavaScript mask-secrets-in-a-picture.js REQUEST.json
//   osascript -l JavaScript mask-secrets-in-a-picture.js serve      (one REQUEST per line of standard input, one answer per line)
//   REQUEST: { pictures: [path], patterns: [regex], level: "fast" | "accurate", pad, stream?, bands?: { margin, keep } }
//   answers: { masked: [{ picture, boxes: [{ x, y, width, height }], rows_read, ms }] }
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
ObjC.import('CoreImage');
ObjC.import('CoreGraphics');
ObjC.import('ImageIO');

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

// A line (or band) and a run of rows meet when they share a row.
const meets = (line, run) => line.y < run.y1 && line.y + line.height > run.y0;
const meetsAny = (line, runs) => runs.some(run => meets(line, run));

// Reads the text lines inside each band (full-width rows [y0, y1) in Vision's bottom-up pixels) and answers the secret lines
// that meet `runs` (the rows that changed; the whole frame when every row is read) as unpadded pixel boxes. A line that
// meets no changed row is the same pixels as in the frame before, so its verdict then still holds and it is not answered
// again here. A line that meets a changed row and touches a band's inner edge may have been cut by it, so that band grows
// past the line by `margin` and is read again, until no such line touches an edge that is not the frame's own. Vision is
// given the band itself (a view of the frame's rows), not the whole frame with a region of interest.
function readBands(cgImage, width, height, bands, runs, patterns, level, margin) {
  const lines = [];
  for (let band of bands) {
    for (;;) {
      const request = $.VNRecognizeTextRequest.alloc.init;
      request.recognitionLevel = level === 'accurate' ? $.VNRequestTextRecognitionLevelAccurate : $.VNRequestTextRecognitionLevelFast;
      request.usesLanguageCorrection = false;
      const tall = band.y1 - band.y0;
      const rows = tall < height ? $.CGImageCreateWithImageInRect(cgImage, $.NSMakeRect(0, height - band.y1, width, tall)) : cgImage;
      if (isNil(rows)) fail('could not take rows ' + band.y0 + ' to ' + band.y1 + ' of the picture');
      const handler = $.VNImageRequestHandler.alloc.initWithCGImageOptions(rows, $({}));
      if (!handler.performRequestsError($([request]), Ref())) fail('Vision could not read the picture');
      const found = [];
      let down = band.y0, up = band.y1;
      const results = request.results;
      for (let index = 0; index < Number(results.count); index += 1) {
        const observation = results.objectAtIndex(index);
        const box = observation.boundingBox;  // normalized to the band
        const line = { x: box.origin.x * width, y: band.y0 + box.origin.y * tall, width: box.size.width * width, height: box.size.height * tall };
        if (!meetsAny(line, runs)) continue;
        if (band.y0 > 0 && line.y <= band.y0 + 1) down = Math.min(down, Math.max(0, Math.floor(line.y - line.height - margin)));
        if (band.y1 < height && line.y + line.height >= band.y1 - 1) up = Math.max(up, Math.min(height, Math.ceil(line.y + 2 * line.height + margin)));
        const candidate = observation.topCandidates(1).firstObject;
        if (isNil(candidate) || !patterns.some(pattern => pattern.test(candidate.string.js))) continue;
        found.push(line);
      }
      if (down === band.y0 && up === band.y1) { lines.push(...found); break; }
      band = { y0: down, y1: up };
    }
  }
  return lines;
}

// The rows of `current` that differ from `prior` (same size), from one Core Image pass on the GPU: the absolute difference
// of the two frames averaged along each row, in 32-bit floats with no colour matching, so any changed pixel makes its row's
// average non-zero. Answers the runs of changed rows [{ y0, y1 }], bottom-up as Vision counts them, or null when the GPU
// gave no answer (the caller then reads every row).
let gpu;
function changedRuns(prior, current, height) {
  gpu = gpu || $.CIContext.contextWithOptions($({ kCIContextWorkingColorSpace: $.NSNull.null, kCIContextWorkingFormat: $.kCIFormatRGBAf, kCIContextCacheIntermediates: false }));
  const difference = $.CIFilter.filterWithName('CIDifferenceBlendMode');
  difference.setValueForKey(current, 'inputImage');
  difference.setValueForKey(prior, 'inputBackgroundImage');
  const rows = $.CIFilter.filterWithName('CIRowAverage');
  rows.setValueForKey(difference.outputImage, 'inputImage');
  rows.setValueForKey($.CIVector.vectorWithCGRect(current.extent), 'inputExtent');
  const averages = rows.outputImage;
  const cg = gpu.createCGImageFromRectFormatColorSpace(averages, averages.extent, $.kCIFormatRGBAf, $.CGColorSpaceCreateWithName($.kCGColorSpaceExtendedLinearSRGB));
  if (isNil(cg) || Number($.CGImageGetWidth(cg)) !== height) return null;
  const bytes = $.NSString.alloc.initWithDataEncoding(ObjC.castRefToObject($.CGDataProviderCopyData($.CGImageGetDataProvider(cg))), $.NSISOLatin1StringEncoding).js;
  // Each row's average is four floats; red, green and blue are its 12 bytes (a difference blend's alpha is always opaque).
  const changed = row => /[^\0]/.test(bytes.substr(row * 16, 12));
  const runs = [];
  for (let row = 0; row < height; row += 1) {
    if (!changed(row)) continue;
    let end = row;
    while (end + 1 < height && changed(end + 1)) end += 1;
    runs.push({ y0: row, y1: end + 1 });
    row = end;
  }
  return runs;
}

// The bands to read again: each run of changed rows grown by `margin`, grown again to hold whole every earlier secret line
// that meets a changed row, and joined with any band it now meets.
function bandsToRead(runs, priorLines, margin, height) {
  const bands = runs.map(run => ({ y0: Math.max(0, run.y0 - margin), y1: Math.min(height, run.y1 + margin) }));
  for (const band of bands) for (const line of priorLines) {
    if (meets(line, band) && meetsAny(line, runs)) { band.y0 = Math.min(band.y0, Math.floor(line.y)); band.y1 = Math.max(band.y1, Math.ceil(line.y + line.height)); }
  }
  bands.sort((a, b) => a.y0 - b.y0);
  const joined = [];
  for (const band of bands) {
    const last = joined[joined.length - 1];
    if (last && band.y0 <= last.y1) last.y1 = Math.max(last.y1, band.y1); else joined.push({ ...band });
  }
  return joined;
}

// The last frame of each stream (`request.stream`, a name the caller gives one source of frames: a display, a window, a
// camera), kept so the next frame of that stream re-reads only the rows that changed. At most `keep` streams are kept,
// the least recently seen dropped first.
const streams = new Map();

function maskOne(path, patterns, level, pad, stream, bands) {
  const started = now();
  // Decoded once, here: the GPU comparison, every band Vision reads and the painting all use these pixels, where a lazily
  // decoded picture would be decoded again by each of them.
  const bytes = $.NSData.dataWithContentsOfFile(path);
  const source = isNil(bytes) ? null : $.CGImageSourceCreateWithData(bytes, null);
  // Bytes that are no picture give a source with no image in it (a C null JXA does not show as nil), so the count is asked.
  if (isNil(source) || Number($.CGImageSourceGetCount(source)) < 1) fail('could not decode ' + path);
  const cgImage = $.CGImageSourceCreateImageAtIndex(source, 0, $({ kCGImageSourceShouldCacheImmediately: true }));
  if (isNil(cgImage) || !(Number($.CGImageGetWidth(cgImage)) > 0)) fail('could not decode ' + path);
  const rep = $.NSBitmapImageRep.alloc.initWithCGImage(cgImage);
  const width = Number($.CGImageGetWidth(cgImage)), height = Number($.CGImageGetHeight(cgImage));
  const prior = stream ? streams.get(stream) : undefined;
  const image = stream ? $.CIImage.imageWithCGImage(cgImage) : null;
  let lines, read = height, same = false;
  const runs = prior && prior.width === width && prior.height === height ? changedRuns(prior.image, image, height) : null;
  if (runs) {
    const toRead = bandsToRead(runs, prior.lines, bands.margin, height);
    const kept = prior.lines.filter(line => !meetsAny(line, runs));
    lines = kept.concat(toRead.length ? readBands(cgImage, width, height, toRead, runs, patterns, level, bands.margin) : []);
    read = toRead.reduce((sum, band) => sum + band.y1 - band.y0, 0);
    same = !runs.length;
  } else {
    const whole = [{ y0: 0, y1: height }];
    lines = readBands(cgImage, width, height, whole, whole, patterns, level, bands.margin);
  }
  const boxes = lines.map(line => ({ x: Math.max(0, line.x - pad), y: Math.max(0, line.y - pad), width: line.width + 2 * pad, height: line.height + 2 * pad }));
  // A frame whose every pixel equals its stream's last frame, painted with the same pad, is that frame's masked picture
  // byte for byte, so the masked bytes kept from it are written again rather than drawn and encoded again.
  let png = same && prior.pad === pad ? prior.png : null;
  if (boxes.length && !png) {
    const { canvas, context } = drawable(rep);
    $.NSGraphicsContext.saveGraphicsState;
    $.NSGraphicsContext.setCurrentContext(context);
    rep.drawInRect($.NSMakeRect(0, 0, width, height));
    $.NSColor.blackColor.setFill;
    for (const box of boxes) $.NSRectFill($.NSMakeRect(box.x, box.y, box.width, box.height));
    $.NSGraphicsContext.restoreGraphicsState;
    png = canvas.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    if (isNil(png)) fail('could not draw ' + path);
  }
  if (stream) {
    streams.delete(stream);
    streams.set(stream, { width, height, image, lines, pad, png: boxes.length ? png : null });
    while (streams.size > bands.keep) streams.delete(streams.keys().next().value);
  }
  // A picture with no secret line holds nothing to paint, so it is left exactly as it was (no redraw, no new PNG).
  if (!boxes.length) return { picture: path, boxes: [], rows_read: read, ms: Math.round(now() - started) };
  if (!png.writeToFileAtomically(path, true)) fail('could not write ' + path);
  // Boxes are said from the top left, as the picture's other users point at it.
  return { picture: path, boxes: boxes.map(box => ({ x: Math.round(box.x), y: Math.round(height - box.y - box.height), width: Math.round(box.width), height: Math.round(box.height) })), rows_read: read, ms: Math.round(now() - started) };
}

function answerTo(request) {
  const patterns = (request.patterns || []).map(compile);
  if (!patterns.length) fail('no secret patterns were given, so nothing could be masked');
  const bands = request.bands || {};
  if (request.stream && !(bands.margin > 0 && bands.keep > 0)) fail('a stream needs bands.margin and bands.keep');
  return { masked: request.pictures.map(path => maskOne(path, patterns, request.level, request.pad ?? 2, request.stream, bands)) };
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
