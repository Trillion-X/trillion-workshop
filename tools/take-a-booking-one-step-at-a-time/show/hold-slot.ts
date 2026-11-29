// tools/take-a-booking-one-step-at-a-time/show/hold-slot.ts
//
// PURPOSE
//   The step of a booking that needs the server's fact: choosing a time, which may have been taken since the times were read. The
//   screen shows the time chosen with its button pending and asks the step tool to keep it as the booking's time; this says what
//   happened in words the screen draws: the time is kept, or it is not and why (the tool's own words). Nothing holds a time for
//   anyone before the booking is made: choosing another time replaces the one chosen, and the times stay open to everyone.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A refused time is never kept as chosen: the answer is `held: false` with the tool's words, or the page's `failed` words when
//      the failure has none.
//   2. The times offered after a refusal are the open times read again from the server, the one owner of what is open. A refusal
//      is never taken to mean the time is gone (Nov 29 2026: a refusal for another reason took each picked time off the list);
//      when the times cannot be read again, the times offered before are offered unchanged.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
export type Slot = { startIso: string; endIso: string };
export type Held = { held: true } | { held: false; message: string };

export async function holdSlot(hold: () => Promise<unknown>, failed: string): Promise<Held> {
  try {
    await hold();
    return { held: true };
  } catch (caught) {
    return { held: false, message: caught instanceof Error && caught.message ? caught.message : failed };
  }
}

/** The open times after a refusal: read again, or the times offered before when they cannot be read. */
export async function openTimesAfterRefusal(read: () => Promise<Slot[]>, before: Slot[]): Promise<Slot[]> {
  try {
    return await read();
  } catch {
    return before;
  }
}
