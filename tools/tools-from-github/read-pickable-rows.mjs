// tools/tools-from-github/read-pickable-rows.mjs
//
// Purpose
//   Reads the named styles and named recipes two open-source repositories publish, and writes one reference row for each
//   (kind motion_template), so a person or an AI can pick a look by its name and be told which tool renders it and under what
//   licence condition. Nothing of the repositories' own text is copied: a row keeps the name, the category, a one-line
//   description the repository itself gives, where the item lives (repository, path, commit) and the tool row that renders it.
//
//     node tools/tools-from-github/read-pickable-rows.mjs            prints the rows as JSON (read from GitHub now)
//     node tools/tools-from-github/read-pickable-rows.mjs --count    prints how many rows each repository gives
//     node tools/tools-from-github/read-pickable-rows.mjs --sql --database NAME   prints the input of tool:run-sql-in-my-database that keeps the rows in content_devices:
//                                                                    one insert per row, only where its id is not there yet (a rerun adds 0); the last
//                                                                    statement counts the rows by repository so a dry run (drop `then`) can be read first;
//                                                                    the tool takes at most 200 statements, so send the inserts in two batches
//
// Non-negotiable invariants
//   1. A row is made only from a file the repository publishes at the commit named in the row; no name is typed here.
//   2. Reference only: the guide texts and recipe bodies are never copied, only their name, category and one-line description.
//   3. Each row names the tool row that renders it (tool:github:...), which must be a row of what-this-tool-does-and-how-to-run-it.json.
//   4. The licence condition of a repository is written once, here, from the licence file the repository states, with the clause quoted.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const card = JSON.parse(readFileSync(resolve(here, 'what-this-tool-does-and-how-to-run-it.json'), 'utf8')).records.map(r => r.payload);

const SOURCES = [
  {
    repo: 'lemomo-ai/lemo-opuscar',
    tool: 'tool:github:lemomo-ai-lemo-opuscar',
    index: 'styles/',
    condition: {
      code_and_tools: 'MIT (LICENSE rule 4): usable, including commercially.',
      guides: 'CC BY-NC 4.0 (LICENSE rule 2): each style\'s STYLE.md and DEMO.md and the guides. Not usable in a product or service run for commercial advantage, not for sale, not shared on.',
      grant: 'LICENSE, "ADDITIONAL PERMISSION FOR THE DOCS": "a worldwide, royalty-free, non-exclusive, irrevocable permission to you and the people working with you on a film (staff, contractors, the client) to read, follow, copy and adapt the docs to make your own films (commercial and client films included), and to include them, or versions you adapted, in the project files you deliver for that film."',
      limit: 'LICENSE: "This permission does not cover sharing the docs or adapted versions with others beyond those people and those project files, or selling them."',
      films_made: 'LICENSE, "FILMS YOU MAKE": "Films you make with the library are yours, commercial films included, and need no credit; third-party material you use in them (for example samples under CC BY) keeps its own terms."',
      demo_films: 'CC BY 4.0 (LICENSE rule 3): credit "Lemo-Opuscar by Lemomo (LemoLab)" with a link and say if changed; third-party footage, music and maps keep their own licences; six narration tracks, the character Clawd and third-party marks are outside every licence.',
      commercial: 'Anything beyond the grant (selling the docs, putting them into a product or service) needs a written commercial licence from the maker.',
    },
  },
  {
    repo: 'Vincentwei1021/video-shotcraft',
    tool: 'tool:github:vincentwei1021-video-shotcraft',
    index: 'references/shots/',
    condition: {
      code_and_tools: 'Apache-2.0 (README "License": "Code and docs: Apache-2.0"): usable, including commercially, with the licence notice kept.',
      remotion: 'README: "Remotion has its own license: free for individuals and small teams, companies may need a paid license." Rendering a recipe needs Remotion, so a paid Remotion licence may be owed.',
      audio: 'README: "Freesound audio: each file under its recorded license; retain the project manifest and publish required CC BY credits."',
    },
  },
];

const get = async url => { const r = await fetch(url, { headers: { 'user-agent': 'tool-index', accept: 'application/vnd.github+json' } }); if (!r.ok) throw new Error(`${url}: ${r.status}`); return r; };
const raw = (repo, sha, path) => get(`https://raw.githubusercontent.com/${repo}/${sha}/${path}`).then(r => r.text());
const fm = text => Object.fromEntries((text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '').split('\n').map(l => l.match(/^([^:]+):\s*(.*)$/)).filter(Boolean).map(m => [m[1].trim(), m[2].trim()]));

async function treeOf(repo) {
  const meta = await (await get(`https://api.github.com/repos/${repo}`)).json();
  const sha = (await (await get(`https://api.github.com/repos/${repo}/commits/${meta.default_branch}`)).json()).sha;
  const tree = await (await get(`https://api.github.com/repos/${repo}/git/trees/${sha}?recursive=1`)).json();
  if (tree.truncated) throw new Error(`${repo}: the file list is cut off`);
  return { sha, html_url: meta.html_url, paths: tree.tree.filter(i => i.type === 'blob').map(i => i.path) };
}

const facts = (src, tree, extra) => ({ reference_only: true, source_repository: tree.html_url, source_commit: tree.sha, rendered_by: src.tool, licence_condition: src.condition, ...extra });

export async function pickableRows(only) {
  const rows = [];
  for (const src of SOURCES.filter(s => !only || s.repo === only)) {
    if (!card.some(t => t.id === src.tool)) throw new Error(`${src.tool} is not a row of the tool card`);
    const tree = await treeOf(src.repo);
    const slug = src.repo.split('/')[1].toLowerCase();
    if (src.repo.startsWith('lemomo-ai/')) {
      for (const path of tree.paths.filter(p => /^styles\/[^/_][^/]*\/style\.json$/.test(p)).sort()) {
        const s = JSON.parse(await raw(src.repo, tree.sha, path));
        rows.push({ id: `record:motion-template:${slug}:${s.slug}`, kind: 'motion_template', name: s.en, facts: facts(src, tree, {
          source_path: path.replace(/style\.json$/, ''), name_cn: s.cn, group: s.category_en, group_cn: s.category_cn,
          looks_like: s.line, suits: s.uses, demo_film: s.film, demo_seconds: s.dur, pick_by: s.slug }) });
      }
    } else {
      for (const path of tree.paths.filter(p => /^references\/shots\/[^/]+\/[^/]+\.md$/.test(p)).sort()) {
        const [, group, file] = path.match(/^references\/shots\/([^/]+)\/([^/]+)\.md$/);
        const f = fm(await raw(src.repo, tree.sha, path));
        rows.push({ id: `record:motion-template:${slug}:${group}-${file}`, kind: 'motion_template', name: f.name ?? file, facts: facts(src, tree, {
          source_path: path, group, looks_like: f['一句话'] ?? null, suits: f['适用'] ?? null, duration: f['时长'] ?? null, energy: f['能量'] ?? null, tag: f['标签'] ?? null, pick_by: f.name ?? file }) });
      }
    }
  }
  return rows;
}

const GROUP_OF = { 'tool:github:lemomo-ai-lemo-opuscar': 'lemo-opuscar', 'tool:github:vincentwei1021-video-shotcraft': 'video-shotcraft' };

/** The content_devices columns one reference row fills. Nothing of the repository's guide text is kept. */
export const deviceOf = row => {
  const f = row.facts;
  const repo = GROUP_OF[f.rendered_by];
  const lemo = repo === 'lemo-opuscar';
  const commit = f.source_commit;
  return {
    id: `record:content-devices:${repo}:${f.pick_by}${lemo ? '' : `:${f.group}`}`,
    device_id: `${repo}:${lemo ? '' : `${f.group}/`}${f.pick_by}`,
    device: row.name,
    group: `${repo}/${f.group}`,
    also: lemo ? [f.name_cn, f.pick_by].filter(Boolean).join('; ') : null,
    what_it_does: f.looks_like ?? null,
    how_built: f.rendered_by,
    source: `${f.source_repository.slice('https://github.com/'.length)}@${commit} ${f.source_path}`,
    fits: Array.isArray(f.suits) ? f.suits.join(', ') : (f.suits ?? null),
    verification: 'Reference only: read from the repository\'s own file at the commit named in source',
    extra: JSON.stringify({ reference_only: true, licence_condition: f.licence_condition, demo: lemo ? { film: f.demo_film, seconds: f.demo_seconds, path: `${f.source_path}demo/` } : { duration: f.duration, energy: f.energy, tag: f.tag } }),
  };
};
const COLUMNS = ['id', 'device_id', 'device', 'group', 'also', 'what_it_does', 'how_built', 'source', 'fits', 'verification', 'extra'];

export const sqlInput = (rows, database) => {
  if (!database) throw new Error('--sql needs --database NAME: the owner\'s own database that keeps content_devices');
  const devices = rows.map(deviceOf);
  const ids = new Set(devices.map(d => d.id));
  if (ids.size !== devices.length) throw new Error('two rows make the same id');
  const cols = COLUMNS.map(c => `"${c}"`).join(', ');
  return {
    database,
    then: 'commit',
    statements: [
      ...devices.map(d => ({ sql: `insert into content_devices (${cols}) select ${COLUMNS.map((_, i) => `$${i + 1}`).join(', ')} where not exists (select 1 from content_devices where id = $1)`, params: COLUMNS.map(c => d[c]) })),
      { sql: 'select count(*) filter (where "group" like $1) lemo, count(*) filter (where "group" like $2) shotcraft, count(*) total from content_devices', params: ['lemo-opuscar/%', 'video-shotcraft/%'] },
    ],
  };
};

if (startedAsThisProgram()) {
  const rows = await pickableRows();
  if (process.argv.includes('--sql')) process.stdout.write(`${JSON.stringify(sqlInput(rows, process.argv[process.argv.indexOf('--database') + 1]))}\n`);
  else if (process.argv.includes('--count')) {
    const by = {};
    for (const r of rows) by[r.facts.rendered_by] = (by[r.facts.rendered_by] ?? 0) + 1;
    process.stdout.write(`${JSON.stringify(by)}\n`);
  } else process.stdout.write(`${JSON.stringify(rows, null, 1)}\n`);
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
