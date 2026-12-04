// Exercise the real browser's pointer target. Enlarged CSS boxes are not sufficient: pointer-events, clipping,
// occlusion and the minimum boundary must change the actual result. These cases use the owner's unchanged 24px rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { askTheDesignJudges } from '../on-this-computer/ask-the-design-judges.mjs';
import { openBrowser } from '../../headless-browser/devtools.mjs';

const html = `<!doctype html><html lang="en"><head><title>Actual pointer targets</title><style>
body{margin:40px;font:16px sans-serif}.row{display:flex;gap:48px;margin:40px}
button{box-sizing:border-box;padding:0;border:0;border-radius:0;width:16px;height:16px;position:relative}
.expanded::after{content:'';position:absolute;inset:-8px}
.no-pointer::after{pointer-events:none}.clip{width:16px;height:16px;overflow:hidden}
.plain{width:24px;height:24px}.fraction{width:23.5px;height:24px}
.covered{position:relative}.cover{position:absolute;left:-8px;top:-8px;width:32px;height:32px;z-index:5}
.circle::after{border-radius:50%}
</style></head><body><main><div class="row">
<button id="small" aria-label="Small"></button>
<button id="expanded" class="expanded" aria-label="Expanded"></button>
<button id="no-pointer" class="expanded no-pointer" aria-label="No pointer"></button>
<div class="clip"><button id="clipped" class="expanded" aria-label="Clipped"></button></div>
</div><div class="row">
<button id="plain" class="plain" aria-label="Exact minimum"></button>
<button id="fraction" class="fraction" aria-label="Below minimum"></button>
<div class="covered"><button id="covered" class="expanded" aria-label="Covered"></button><div class="cover"></div></div>
<button id="circle" class="expanded circle" aria-label="Nonrectangular"></button>
</div><div class="row"><div id="shadow" role="button" tabindex="0" aria-label="Shadow content" style="width:16px;height:16px"></div></div>
</main><script>window.presses=[];for(const button of document.querySelectorAll('button'))button.addEventListener('click',()=>presses.push(button.id));document.getElementById('shadow').attachShadow({mode:'open'}).innerHTML='<span style="display:block;width:32px;height:32px">x</span>';</script></body></html>`;
const rule = {
  id: 'actual-target-size', reads: { kind: 'controls', controls: ['main button', '#expanded', '#shadow'], minimum_hit_size: 24 },
  state: '{text}: {width}x{height} ({size_read_as})', says: '{text} has too little target area',
  fails_when: [{ value: 'smaller', op: 'lt', than: 24 }],
  calibration: [{ values: { smaller: 18 }, expect: true }, { values: { smaller: 24 }, expect: false },
    { values: { smaller: 44 }, expect: false }, { values: { smaller: 0 }, expect: true }],
};
const widths = [{ id: 'fixture', width: 800, height: 600 }];

async function onPage(work) {
  const server = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { return await work(`http://127.0.0.1:${server.address().port}`); }
  finally { server.close(); }
}
const judge = (url, rules) => askTheDesignJudges({ url, rubrics: rules, widths, settle_ms: 20, browser: process.env.BROWSER_EXECUTABLE || 'chromium' });

test('a real pseudo-element target passes while absent, disabled and clipped expansion fail', async () => onPage(async url => {
  const report = await judge(url, [rule]);
  assert.deepEqual(report.refused, []);
  assert.deepEqual(report.calibration.map(one => [one.correct, one.of, one.passed]), [[4, 4, true]]);
  assert.deepEqual(report.findings.map(one => one.where).sort(), ['Below minimum', 'Clipped', 'No pointer', 'Small']);
  assert.deepEqual(report.verdicts.filter(one => one.accepted).map(one => one.state).sort(), [
    'Exact minimum: 24x24 (observed minimum hit square)', 'Expanded: 24x24 (observed minimum hit square)',
  ]);
  assert.equal(report.verdicts.filter(one => one.state.startsWith('Expanded:')).length, 1, 'overlapping selectors do not repeat a control');
  assert.match(report.findings.find(one => one.where === 'Below minimum').state, /23\.5x24/, 'a fractional size is not rounded into a pass');
  assert.deepEqual(report.not_read.map(one => one.where).sort(), ['Covered', 'Nonrectangular', 'Shadow content']);
  assert.ok(report.not_read.filter(one => one.where !== 'Shadow content').every(one => /no 24px hit square was observed/.test(one.why)));
  assert.match(report.not_read.find(one => one.where === 'Shadow content').why, /no complete target geometry/);
}));

test('an actual click outside the visible box reaches only the enabled expanded control', async () => onPage(async url => {
  const page = await openBrowser(process.env.BROWSER_EXECUTABLE || 'chromium', widths[0]);
  try {
    await page.send('Page.enable');
    await page.send('Page.navigate', { url });
    await page.send('Runtime.evaluate', { expression: 'document.readyState === "complete" || new Promise(done=>addEventListener("load",done,{once:true}))', awaitPromise: true });
    for (const id of ['expanded', 'no-pointer', 'clipped']) {
      const { result } = await page.send('Runtime.evaluate', { returnByValue: true,
        expression: `(()=>{const b=document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();return {x:b.left-6,y:b.top-6};})()` });
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...result.value, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...result.value, button: 'left', clickCount: 1 });
    }
    const { result } = await page.send('Runtime.evaluate', { expression: 'window.presses', returnByValue: true });
    assert.deepEqual(result.value, ['expanded']);
  } finally { page.close(); }
}));

test('ordinary control readers retain their visible-box contract without extra measurement', async () => onPage(async url => {
  const { minimum_hit_size, ...reads } = rule.reads;
  const report = await judge(url, [{ ...rule, reads: { ...reads, controls: ['#expanded'] }, state: '{text}: {width}x{height}' }]);
  assert.deepEqual(report.findings.map(one => one.state), ['Expanded: 16x16']);
  assert.deepEqual(report.not_read, []);
}));

test('invalid requested geometry is unread, and missing controls are never a pass', async () => onPage(async url => {
  const report = await judge(url, [
    { ...rule, id: 'invalid', reads: { ...rule.reads, minimum_hit_size: -1 } },
    { ...rule, id: 'absent', reads: { ...rule.reads, controls: ['#not-here'] } },
  ]);
  assert.deepEqual(report.verdicts, []);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.not_read.map(one => one.rubric), ['invalid', 'absent']);
}));
