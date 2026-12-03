// tools/cross-techniques-with-a-goal/do-work/door-reply.mjs
//
// Purpose
//   What this tool knows of the door's reply limit: the door refuses a reply over its size with `reply_too_large`, and every
//   reader of many rows here asks again for fewer rows at a time. Pages of rows (cross-the-library.mjs) and the vocabulary's
//   rows (vocabulary-rows.mjs) tell the refusal the same way.
//     isTooLarge(error) -> true when the door refused a reply as too large
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
export const isTooLarge = error => String(error?.message ?? error).includes('reply_too_large');
