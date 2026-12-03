import { readFileSync, realpathSync } from 'node:fs';
import { text as readStdin } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { judge } from '../../judge-words/do-work/judge-words.mjs';
import { planAuthorRemove, planAuthorSave } from '../do-work/author-a-tour.mjs';
import { foldTours } from '../do-work/tour.mjs';

const settings = JSON.parse(readFileSync(new URL('../../tours-screen/read-data/tours.json', import.meta.url), 'utf8'));

function plan(verb, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Give one tour request object.');
  const tours = input.tours === undefined ? [] : input.tours;
  if (!Array.isArray(tours)) throw new Error('Give the current tour rows as a list, oldest first.');
  if (verb === 'remove') return planAuthorRemove({ tour_id: input.tour_id, tours, settings });
  if (verb !== 'save') throw new Error('Choose save or remove.');
  return planAuthorSave({
    input, tours, settings, now: () => new Date(),
    isRunnable: definition => Object.hasOwn(foldTours([definition]), definition.id),
    judgeWords(value) {
      const answer = judge({ rules: input.rules, value, fields: ['title', 'summary', 'text', 'label', 'description'], kind: 'tour' });
      return answer.passed ? [] : answer.lines.length ? answer.lines : [answer.said];
    },
  });
}

export function runVerb(verb, input) {
  const { result, writes } = plan(verb, input);
  return { ...result, writes };
}

if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  try {
    console.log(JSON.stringify({ result: runVerb(process.argv[2], JSON.parse(await readStdin(process.stdin))) }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
