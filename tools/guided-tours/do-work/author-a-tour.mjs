import { defineTour, planShowTour, tourIdOf } from './define-a-tour-for-the-moment.mjs';
import { audienceMatches, audienceOf } from './tour-audience.mjs';
import { foldTours } from './tour.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' ? value.trim() : '';

function triggersFor(start, id) {
  if (start?.on === 'on-demand') return [];
  if (start?.on === 'first-visit') {
    return [{ reason: 'first-visit', on_event: { event_kind: 'first-use-ready' }, once_key: id }];
  }
  if (start?.on === 'on-event' && text(start.event_kind)) {
    if (start.match !== undefined && !object(start.match)) throw new Error('An event match needs an object of event fields.');
    const on_event = { event_kind: text(start.event_kind), ...(start.match ? { match: start.match } : {}) };
    return [{ reason: 'on-event', on_event, once_key: id }];
  }
  throw new Error('Say when the tour starts: on-demand, first-visit, or on-event with event_kind.');
}

/** Plan one tour row for the caller's authorized store. The caller enforces its write rights. */
export function planAuthorSave({ input, tours = [], settings, now, judgeWords, isRunnable, by = null }) {
  const audience = audienceOf(input?.audience);
  const source = object(input.tour) ? input.tour : {};
  const proposedId = tourIdOf(source, settings);
  const known = foldTours(tours);
  const exactId = text(source.id);
  const earlierId = Object.hasOwn(known, exactId) ? exactId : proposedId;
  const earlier = Object.hasOwn(known, earlierId) ? known[earlierId] : null;
  if (earlier && JSON.stringify(audienceOf(earlier.audience)) !== JSON.stringify(audience)) {
    throw new Error('Keep the existing tour audience. Use a new tour id for a different audience.');
  }
  const id = earlier?.id ?? proposedId;
  if (id === settings.id_prefix) throw new Error('Give the tour an id that contains a letter or number.');
  const definition = defineTour({ ...source, triggers: triggersFor(input.start, id) }, {
    earlier: earlier ?? { id, revision: 0 }, by, now, settings,
    urgencyLevels: settings.urgency_levels, judgeWords, isRunnable,
  });
  const row = { ...definition, audience };
  return {
    writes: [{ address_label: settings.tours_label, expected_revision: earlier?.revision ?? null, payload: row }],
    result: { tour_id: row.id, revision: row.revision, audience },
  };
}

/** Plan a tombstone in the same authorized store that supplied the rows. */
export function planAuthorRemove({ tour_id, tours = [], settings }) {
  const id = text(tour_id);
  const known = foldTours(tours);
  if (!Object.hasOwn(known, id)) throw new Error('Give a tour id from the current tour rows.');
  return {
    writes: [{
      address_label: settings.tours_label, expected_revision: known[id].revision ?? null,
      payload: { kind: 'walkthrough-definition', id, status: 'deleted' },
    }],
    result: { removed: id },
  };
}

/** The host supplies the admitted viewer separately from the request and writes only to their show label. */
export function planAuthorShow({ input, viewer, tours = [], settings, now, by = null }) {
  const id = text(input?.tour_id);
  const known = foldTours(tours);
  if (!Object.hasOwn(known, id) || !audienceMatches(known[id].audience, viewer)) {
    throw new Error('Choose a tour available to this signed-in person.');
  }
  return planShowTour({ input: { tour_id: id, by }, settings, now });
}
