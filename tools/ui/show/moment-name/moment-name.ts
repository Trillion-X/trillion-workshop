// tools/ui/show/moment-name/moment-name.ts
//
// The moment a thing was made, as it goes into a file name. The recorders (tools/record-audio,
// tools/record-voice-and-meetings) name each recording with it, and the message sender names the folder a message's files
// go into with it. It lives here, apart from the recorders, so a page that only names a moment loads no recorder.

/** The moment a thing was made, as it goes into a file name: 2026-09-29 14.03.12. */
export function momentName(at: Date) {
  const two = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}`;
}
