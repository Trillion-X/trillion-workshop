// tools/look-at-screen/test/draw-lines.js
//
// Draws lines of text on a white picture, for the masker's tests: a picture holding known words at known rows.
//   osascript -l JavaScript draw-lines.js OUT.png WIDTH HEIGHT '[{"text":"...","x":40,"y":100}]'
// y counts from the top, as the masker's answers do.
ObjC.import('Foundation');
ObjC.import('AppKit');

function run(argv) {
  const [out, width, height, lines] = [argv[0], Number(argv[1]), Number(argv[2]), JSON.parse(argv[3])];
  const canvas = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, width, height, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(canvas));
  $.NSColor.whiteColor.setFill;
  $.NSRectFill($.NSMakeRect(0, 0, width, height));
  const look = $({ NSFont: $.NSFont.fontWithNameSize('Menlo', 22), NSColor: $.NSColor.blackColor });
  for (const line of lines) $(line.text).drawAtPointWithAttributes($.NSMakePoint(line.x, height - line.y - 26), look);
  $.NSGraphicsContext.restoreGraphicsState;
  canvas.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})).writeToFileAtomically(out, true);
  return out;
}
