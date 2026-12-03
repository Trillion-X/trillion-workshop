import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';

const defaults = {
  candidateMatchRatio: 0.55,
  maxInnerPauseMs: 650,
  splitOnPauseMs: 1400,
  minPaceWpm: 85,
  maxPaceWpm: 250,
  minIntegratedLufs: -30,
  maxIntegratedLufs: -10,
  maxPeakDbfs: -0.1,
  fillers: ['uh', 'um', 'erm', 'hmm'],
};

const tokenize = text => text.toLowerCase().replaceAll('’', "'").normalize('NFKD')
  .replace(/\p{Mark}/gu, '').match(/[\p{Letter}\p{Number}]+(?:'[\p{Letter}\p{Number}]+)*/gu) ?? [];
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const overlaps = (a, b) => a.identity === b.identity && a.start_ms < b.end_ms && b.start_ms < a.end_ms;

function unique(input, field) {
  return input.length > 0 && input.every(row => row && typeof row[field] === 'string' && row[field].trim())
    && new Set(input.map(row => row[field])).size === input.length;
}

// The line must be paid for in full, but unrelated words before and after a take are free.
function align(expected, timed) {
  const width = timed.length + 1;
  const trace = new Uint8Array((expected.length + 1) * width);
  let previous = new Int32Array(width);
  let current = new Int32Array(width);
  const [match, change, drop, insert] = [1, 2, 3, 4];
  const cost = expected.length + 1;
  for (let i = 1; i <= expected.length; i++) {
    current[0] = i * cost;
    trace[i * width] = drop;
    for (let j = 1; j < width; j++) {
      const same = expected[i - 1] === timed[j - 1].token;
      let score = previous[j - 1] + (same ? -1 : cost);
      let op = same ? match : change;
      if (previous[j] + cost < score) {
        score = previous[j] + cost;
        op = drop;
      }
      if (current[j - 1] + cost < score) {
        score = current[j - 1] + cost;
        op = insert;
      }
      current[j] = score;
      trace[i * width + j] = op;
    }
    [current, previous] = [previous, current];
  }

  let i = expected.length;
  let j = 0;
  for (let end = 1; end < width; end++) if (previous[end] < previous[j]) j = end;
  const end = j;
  const events = [];
  while (i > 0) {
    const op = trace[i * width + j];
    events.push({
      op,
      expected: op === insert ? undefined : expected[i - 1],
      heard: op === drop ? undefined : timed[j - 1].token,
    });
    if (op !== insert) i--;
    if (op !== drop) j--;
  }

  return {
    start: j, end,
    ratio: events.filter(event => event.op === match).length / expected.length,
    dropped: events.filter(event => event.op === drop).reverse().map(event => event.expected),
    changed: events.filter(event => event.op === change).reverse().map(({ expected, heard }) => ({ expected, heard })),
    inserted: events.filter(event => event.op === insert).reverse().map(event => event.heard),
  };
}

function normalizedWords(recording) {
  const timed = recording.words.flatMap(word => {
    const { start_ms: start, end_ms: end, text } = word ?? {};
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || typeof text !== 'string') {
      throw new Error(`A recording has an invalid timed word: ${recording.identity}`);
    }
    return tokenize(text).map(token => ({
      token, start, end, filler: word.filler === true || word.type === 'filler',
    }));
  });
  timed.sort((a, b) => a.start - b.start || a.end - b.end);
  return timed;
}

function splitTakeGroups(timed, splitOnPauseMs) {
  const groups = [];
  let start = 0;
  for (let at = 1; at < timed.length; at++) {
    if (timed[at].start - timed[at - 1].end >= splitOnPauseMs) {
      groups.push(timed.slice(start, at));
      start = at;
    }
  }
  if (timed.length) groups.push(timed.slice(start));
  return groups;
}

function readTake({ line, expected, recording, group, start, end, found, rules }) {
  const items = group.slice(start, end);
  const startMs = items[0].start;
  const endMs = items.at(-1).end;
  const pace = Math.round(items.length * 60000 / (endMs - startMs));
  const fillers = items.filter(item => item.filler || rules.fillers.includes(item.token)).map(item => item.token);
  const pauses = items.slice(1).map((item, index) => item.start - items[index].end)
    .filter(gap => gap > rules.maxInnerPauseMs);
  const prefixMatches = (items, at) => items[at]?.token === expected[0] && items[at + 1]?.token === expected[1];
  const previousStart = group.slice(Math.max(0, start - expected.length), start);
  const priorRestart = expected.length >= 2 && previousStart.some((_, index) => prefixMatches(previousStart, index));
  const innerRestart = expected.length >= 2 && found.inserted.some((token, at) =>
    token === expected[0] && found.inserted[at + 1] === expected[1]);
  const issues = [];
  if (found.changed.length || found.dropped.length) issues.push('words dropped or changed');
  if (found.inserted.length) issues.push('extra words');
  if (fillers.length) issues.push('filler words');
  if (pauses.length) issues.push('internal pause');
  if (pace < rules.minPaceWpm || pace > rules.maxPaceWpm) issues.push('pace outside the rubric');
  if (innerRestart) issues.push('possible restart within the span');
  return {
    key: `${line.id}:${recording.identity}:${startMs}:${endMs}`,
    identity: recording.identity, name: recording.name ?? null, transcript: recording.transcript,
    start_ms: startMs, end_ms: endMs, match_ratio: Math.round(found.ratio * 1000) / 1000,
    dropped: found.dropped, changed: found.changed, inserted: found.inserted, fillers,
    words_per_minute: pace, pauses_ms: pauses, prior_possible_restart: priorRestart, issues,
  };
}

function candidatesFor(line, recordings, rules) {
  const expected = tokenize(line.text);
  if (!expected.length || expected.length > 300) throw new Error(`Script line ${line.id} must name 1–300 words.`);
  const matches = [];
  for (const recording of recordings) {
    for (const group of recording.groups) {
      const windows = [[0, group.length]];
      for (let runs = 0; runs < 12 && windows.length; runs++) {
        const [left, right] = windows.shift();
        const found = align(expected, group.slice(left, right));
        if (found.ratio < rules.candidateMatchRatio || found.start === found.end) continue;
        const start = left + found.start;
        const end = left + found.end;
        matches.push(readTake({ line, expected, recording, group, start, end, found, rules }));
        if (left < start) windows.push([left, start]);
        if (end < right) windows.push([end, right]);
      }
    }
  }

  return matches.sort((a, b) => a.issues.length - b.issues.length || b.match_ratio - a.match_ratio
    || order(a.identity, b.identity) || a.start_ms - b.start_ms);
}

function addEvidence(take, measurements, judgments, rules, occupied) {
  const source = measurements[take.key] ?? {};
  const delivery = judgments[take.key] ?? {};
  const issues = [...take.issues];
  const types = {
    integrated_lufs: 'number', peak_dbfs: 'number', clipping: 'boolean', face_in_frame: 'boolean',
    eye_line_to_camera: 'boolean', speaker_is_owner: 'boolean', evidence_ref: 'string',
  };
  const unmeasured = Object.entries(types).filter(([key, type]) =>
    typeof source[key] !== type || (type === 'number' && !Number.isFinite(source[key]))
      || (type === 'string' && !source[key].trim())).map(([key]) => key);
  if (!unmeasured.includes('integrated_lufs')
      && (source.integrated_lufs < rules.minIntegratedLufs || source.integrated_lufs > rules.maxIntegratedLufs)) {
    issues.push('speech level outside the rubric');
  }
  if (source.clipping === true || source.peak_dbfs >= rules.maxPeakDbfs) issues.push('clipping or too little peak headroom');
  if (source.face_in_frame === false) issues.push('face outside frame');
  if (source.eye_line_to_camera === false) issues.push('speaker looks away from the lens');
  if (source.speaker_is_owner === false) issues.push('different speaker');
  const reviewed = typeof delivery.why === 'string' && delivery.why.trim()
    && typeof delivery.evidence_ref === 'string' && delivery.evidence_ref.trim();
  if (reviewed && delivery.verdict === 'redo') issues.push(delivery.why);
  const used = occupied.some(prior => overlaps(prior, take));
  const passes = !used && issues.length === 0 && unmeasured.length === 0 && reviewed && delivery.verdict === 'pass';
  return { ...take, issues, unmeasured, measurement_ref: source.evidence_ref ?? null,
    delivery_ref: delivery.evidence_ref ?? null, used, passes: Boolean(passes) };
}

export function measureScriptedTakeCoverage(input = {}) {
  const { lines, recordings, measurements = {}, judgments = {}, previous_basis = null } = input;
  const rules = { ...defaults, ...input.rules };
  if (!Array.isArray(lines) || !unique(lines, 'id') || lines.some(line => typeof line.text !== 'string')) {
    throw new Error('Give the kept script as an ordered list of uniquely identified spoken lines.');
  }
  if (!Array.isArray(recordings) || !unique(recordings, 'identity') || recordings.some(recording => !Array.isArray(recording.words))) {
    throw new Error('Give the piece’s linked recordings and their timed words.');
  }
  if (lines.length > 160 || recordings.length > 120
      || recordings.reduce((count, item) => count + item.words.length, 0) > 80000) {
    throw new Error('The script or transcript data exceed one coverage run. Supply a bounded piece in script order.');
  }
  if (!Array.isArray(rules.fillers) || Object.keys(defaults).some(key => key !== 'fillers' && !Number.isFinite(rules[key]))
      || rules.candidateMatchRatio <= 0 || rules.candidateMatchRatio > 1 || rules.maxInnerPauseMs < 0
      || rules.splitOnPauseMs <= rules.maxInnerPauseMs || rules.minPaceWpm <= 0 || rules.maxPaceWpm < rules.minPaceWpm
      || rules.maxIntegratedLufs < rules.minIntegratedLufs) {
    throw new Error('Coverage rubric thresholds are invalid.');
  }

  const source = recordings.map(recording => ({
    identity: recording.identity, name: recording.name ?? null, transcript: recording.transcript ?? null,
    words: normalizedWords(recording),
  })).sort((a, b) => order(a.identity, b.identity));
  const basis = makeHashCodeHexFromJson({
    lines: lines.map(({ id, text }) => ({ id, text })), recordings: source, rules, measurements, judgments,
  });
  if (previous_basis === basis) return { state: 'unchanged', basis };

  const untranscribed = source.filter(recording => !recording.transcript || !recording.words.length).map(({ identity, name }) =>
    ({ identity, name }));
  const available = source.filter(recording => recording.transcript && recording.words.length).map(recording => ({
    ...recording, groups: splitTakeGroups(recording.words, rules.splitOnPauseMs),
  }));
  const occupied = [];
  const verdicts = [];
  for (const line of lines) {
    const candidates = candidatesFor(line, available, rules).map(take => addEvidence(take, measurements, judgments, rules, occupied));
    const passed = candidates.find(take => take.passes);
    const ready = candidates.find(take => take.issues.length === 0);
    const best = passed ?? ready ?? candidates[0] ?? null;
    let verdict;
    let why;
    if (passed) {
      occupied.push(passed);
      verdict = 'good';
      why = 'Words, sound, picture and delivery passed';
    } else if (ready) {
      verdict = 'needs_review';
      why = 'Candidate needs sound, picture or delivery evidence, or the span is already used';
    } else if (untranscribed.length) {
      verdict = 'pending_transcripts';
      why = 'No usable take in the recordings with timed words yet';
    } else if (best) {
      verdict = 'redo';
      why = `Every matching take has a failure: ${best.issues.join(', ')}`;
    } else {
      verdict = 'missing';
      why = 'No matching take in the complete set of recordings';
    }
    verdicts.push({ line, verdict, why, best_take: best, matching_takes: candidates.length });
  }

  return {
    state: untranscribed.length ? 'transcripts_pending' : 'assessed',
    basis,
    untranscribed,
    verdicts,
    rerecord_card: verdicts.filter(row => row.verdict === 'redo' || row.verdict === 'missing')
      .map(({ line, why }) => ({ ...line, why })),
  };
}
