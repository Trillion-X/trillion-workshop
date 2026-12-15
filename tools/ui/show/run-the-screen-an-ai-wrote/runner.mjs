//
// RUN THE SCREEN AN AI WROTE.
//
// Any AI that answers through the door may write the screen for its answer: one HTML document, any CSS and script, in
// the call's `screen` field (laid on the door's one tool by the door's row, trillion-rust src/mcp/hosts.rs `tool_input`).
// This page holds that code and runs it, while the AI is still typing it, and hands it the answer and one way to act.
// It draws nothing of its own while there is code: no parts, no list of kinds, no rule about what an answer looks like.
// The code decides. Only an answer no screen came for is drawn, by the shared view of a value (`drawAnswer`).
//
// Invariants
// - The code is put into the page as it grows, at most once per animation frame, with its scripts inert; once the call's
//   input is whole, the code is put in once more and its scripts run, once.
// - Before any script runs, `window[words.api_name ?? 'door']` is { answer, onAnswer(fn), run(method, input), tell(text), size() }.
//   `answer` is the `answer` the call itself carried (a show tool's), else the result's structured answer. `run`
//   is the door's one tool (the words' `run_tool`) through the app, as the person who connected it, with a fresh 128-bit request key; it
//   resolves with the door's answer or rejects with the door's words, which are also said above the screen, so a call
//   the door refuses never looks like an empty answer. A call names only its method: the door finds the owner that
//   answers it. `tell` says words in the conversation as the person, so the AI hears what was picked. Nothing else of
//   ours reaches the code.
// - When the call carried no code, the screens to try come in the order the page's own words give (`order`), once the
//   result is in: each a request the words name, run as the person (such as the screen kept for this kind of operation),
//   or the words' rule for the screen the called tool declares (a request with `list` and `page`, below). The first that
//   answers code is run. When none does, the answer is drawn as the shared designed view of a value (`drawAnswer`,
//   draw-the-answer.tsx): a list as rows with their labels, a record as labelled facts, words as words; never raw JSON.
// - A shared screen runs in the opaque screen surface. Only this page holds the account bridge and the consent control.
// - A screen the call carried is kept, once per distinct code (its BLAKE3), through the words' `keep` request; so is one a
//   request marked `keep_what_it_wrote` answered.
// - A request of the page's own that is refused (keeping a screen, reading a kept one) says so above the screen, in the
//   app's words; nothing the page asks fails silently.
// - The page follows the app's light or dark theme (`color-scheme`), so the code's default colors are readable in either.
// - The screen never runs past its frame: it scrolls inside the height the app gives, its full height is told to the app
//   on every change, and when it is taller than its frame and the app can show it full screen, one press asks for that.
// - A script that throws shows its words above the screen, with one press that asks for a new version, through the
//   words' `fix_order` (else `order`), given the error and the code that threw.
// - A request of `order` with `list` and `page` (the words' tool screen) is read while the call runs, when the call
//   carries no code and runs a tool (`method`, the tool's id at `tool_at`): the page asks the door (the `list` request)
//   whether that tool declares pages; if it does, it reads the `entry` file through the `page` request, checks the
//   answer's size and BLAKE3 against the bytes it received, and holds those bytes until the order reaches them, shown as a
//   screen by the words' maker (`made_by`, never one of `mine`, so it asks before it acts). `window.door.input` is the
//   call's input; the answer is the call's result. A file whose bytes do not match, a tool with no pages and a lookup the
//   door refuses give no screen, and a refusal or a mismatch is said.
// - Nothing here branches on what an answer, a screen or an operation is, and no tool is named here: the method that runs a
//   tool, where its id is in the call, and the door's requests that find and read its pages are all the owner's words.

import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { connectModuleSurface, moduleSurfaceDocument, MOST_PENDING_REQUESTS } from '../isolated-module-surface/module-surface-document.mjs';

/** Starts the page. `connect` opens the AI app's bridge (ai-app-bridge.mjs connectToAiApp), `words` are the page's own
 * words, `drawAnswer(box, value)` draws an answer no screen came for and answers the function that takes it down. */
export function runScreens(win, { connect, words = {}, drawAnswer, checkReply }) {
  const doc = win.document;
  const host = doc.getElementById(words.host ?? 'screen');
  let code = null, ran = null, wanted = null, call = null, answer = null, text = '', madeBy = null, tried = false;
  let received = false, failed = false;
  let operationReply, operationProblem;
  let shared = null, looked = null, toolScreen = null, undraw = null;
  const css = Array.from(doc.head.querySelectorAll('style'), style => style.textContent).join('\n');
  const hearers = new Set();
  const app = connect({ onToolInput, onToolResult, content: host });
  // The screen scrolls inside the frame the app gives it, which may be shorter than it asked for (ChatGPT keeps an inline
  // frame at a height it chooses and never scrolls it), and each change of its size is told to the app, once a frame.
  host.style.maxHeight = '100vh';
  host.style.overflowY = 'auto';
  let telling = null, offered = null;
  const tell = () => { telling = null; app.reportSize(); offerAll(); };
  new win.MutationObserver(() => { if (telling === null) telling = win.requestAnimationFrame(tell); })
    .observe(host, { childList: true, subtree: true, characterData: true, attributes: true });
  win.addEventListener('resize', () => offerAll());
  // When the screen is taller than its frame and the app can show it whole, one press asks for that.
  // Once the frame holds all of it (the app grew it), the press goes.
  function offerAll() {
    const place = app.placement?.();
    const fits = host.scrollHeight <= win.innerHeight + 1;
    if (offered && (fits || place?.mode === 'fullscreen')) { offered.remove(); offered = null; app.reportSize(); }
    if (offered || fits || !place?.modes?.includes('fullscreen') || place.mode === 'fullscreen') return;
    offered = say('', words.see_all ?? 'See all', () => { offered = null; app.askDisplayMode('fullscreen').catch(() => {}); });
  }
  // The app's theme, as it says it (`theme` in its host context): the page and the code drawn in it follow it, so default
  // text is never dark on a dark app. Until it says, the device's own preference.
  doc.documentElement.style.colorScheme = 'light dark';
  app.onPlacement?.(context => {
    if (context?.theme !== 'light' && context?.theme !== 'dark') return;
    doc.documentElement.style.colorScheme = context.theme;
    updateShared({ scheme: context.theme });
  });
  const requestKey = () => bytesToHex(win.crypto.getRandomValues(new Uint8Array(16)));
  // The door's one tool, by the name the owner's words give (`run_tool`).
  const send = async (method, input) => {
    const reply = await app.callTool(words.run_tool ?? 'do_one_thing_in_my_account', { method, request_key: requestKey(), input: input ?? {} });
    return checkReply(method, reply);
  };
  // A request the words name, with each "{name}" string in it given its value.
  const asked = (request, values) => JSON.parse(JSON.stringify(request.input ?? {}), (_, value) =>
    typeof value === 'string' && /^\{\w+\}$/.test(value) ? values[value.slice(1, -1)] ?? null : value);
  const at = (value, pointer = '') => pointer.split('/').slice(1).reduce((here, step) => here?.[step], value);
  const forOperation = () => call ? [call.method ?? call.operation, call.input?.tool ?? ''].join(' ').trim() : '';

  function refused(error) {
    say(`${words.refused ?? 'This did not work:'} ${error?.message ?? error}`);
    throw error;
  }

  function ownApi() {
    // What the door refuses is said where the person looks, and still rejects for the code to handle.
    const run = (method, input) => send(method, input).catch(refused);
    return {
      get answer() { return answer; },
      get input() { return call?.input ?? null; },
      onAnswer(hear) { hearers.add(hear); if (answer !== null) hear(answer); return () => hearers.delete(hear); },
      run,
      tell: text => Promise.resolve().then(() => app.sendMessage(String(text))).catch(refused),
      size: () => app.reportSize(),
    };
  }

  // A line this page itself says above the screen, with an optional press.
  function say(text, pressWords = null, onPress = null) {
    const line = doc.createElement('p');
    line.textContent = `${text} `;
    if (pressWords) {
      const press = doc.createElement('button');
      press.textContent = pressWords;
      press.onclick = () => { line.remove(); onPress(); };
      line.append(press);
    }
    host.before(line);
    app.reportSize();
    return line;
  }

  const screenInput = () => ({ html: code, whole: call?.whole === true, input: call?.input ?? null });

  function updateShared(surfaceInput) {
    if (shared?.connected) shared.port.postMessage({ type: 'update', id: 'screen', surfaceInput });
  }

  function closeShared() {
    if (!shared) return;
    const surface = shared;
    shared = null;
    for (const line of surface.approvals.values()) line.remove();
    surface.problem?.remove();
    surface.port.close();
    surface.transfer?.close();
    surface.frame.remove();
  }

  function sharedRequest(surface, request) {
    const { id, type, name, input, text } = request;
    const { approvals, port } = surface;
    if (typeof id !== 'string' || approvals.has(id) || approvals.size >= MOST_PENDING_REQUESTS) return;
    const respond = result => {
      if (shared === surface) port.postMessage({ type: 'response', id, ...result });
    };
    let describe, perform;
    try {
      if (type === 'call' && typeof name === 'string' && name.trim()) {
        const serialized = JSON.stringify(input ?? {});
        const approvedInput = JSON.parse(serialized);
        describe = `${name} ${serialized}`;
        perform = () => send(name, approvedInput);
      } else if (type === 'tell' && typeof text === 'string') {
        describe = `${words.tells ?? 'say in the chat:'} ${JSON.stringify(text)}`;
        perform = () => app.sendMessage(text);
      } else throw new Error('This screen sent a request that could not be read.');
    } catch (error) {
      return respond({ ok: false, message: error.message });
    }
    const line = say(`${words.asks ?? 'This screen wants to run'} ${describe}.`, words.allow ?? 'Allow', async () => {
      if (shared !== surface || !approvals.delete(id)) return;
      try { respond({ ok: true, value: await perform() }); }
      catch (error) {
        if (shared !== surface) return;
        const message = error?.message ?? String(error);
        say(`${words.refused ?? 'This did not work:'} ${message}`);
        respond({ ok: false, message });
      }
    });
    approvals.set(id, line);
  }

  function mountShared() {
    const frame = doc.createElement('iframe');
    frame.title = words.title ?? 'Screen';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    Object.assign(frame.style, { display: 'block', width: '100%', height: `${Math.max(1, win.innerHeight)}px`, border: '0' });
    frame.srcdoc = moduleSurfaceDocument({
      nonce: requestKey(),
      inline: { apiName: words.api_name ?? 'door', css },
    });
    const { port1, port2 } = new win.MessageChannel();
    const surface = { frame, port: port1, transfer: port2, connected: false, whole: false, approvals: new Map(), problem: null };
    shared = surface;
    port1.onmessage = ({ data }) => {
      if (shared !== surface || !data) return;
      if (data.type === 'call' || data.type === 'tell') sharedRequest(surface, data);
      else if (data.type === 'size' && Number.isSafeInteger(data.height) && data.height > 0) frame.style.height = `${data.height}px`;
      else if (data.type === 'failure' && !surface.problem) {
        surface.problem = screenError(typeof data.message === 'string' && data.message || 'This screen could not open.');
      }
    };
    frame.addEventListener('load', () => {
      if (shared !== surface) return;
      const surfaceInput = { ...screenInput(), answer, scheme: doc.documentElement.style.colorScheme };
      connectModuleSurface(frame, surfaceInput, port2);
      surface.transfer = null;
      surface.connected = true;
    }, { once: true });
    host.replaceChildren(frame);
  }

  function paint() {
    wanted = null;
    if (code === null) return;
    if (ran === code) return;
    if (!(words.mine ?? []).includes(madeBy)) {
      if (!shared) mountShared();
      else updateShared(screenInput());
      if (call?.whole) { ran = code; shared.whole = true; }
      return;
    }
    host.innerHTML = code;
    if (call?.whole) {
      ran = code;
      win[words.api_name ?? 'door'] = ownApi();
      for (const old of host.querySelectorAll('script')) {
        const fresh = doc.createElement('script');
        for (const { name, value } of old.attributes) fresh.setAttribute(name, value);
        fresh.textContent = old.textContent;
        old.replaceWith(fresh);
      }
    }
    app.reportSize();
  }
  const soon = () => { if (wanted === null) wanted = win.requestAnimationFrame(paint); };

  function show(newCode, maker) {
    undraw?.();
    undraw = null;
    if (maker !== madeBy || (shared?.whole && newCode !== code)) {
      closeShared();
      if (maker !== madeBy) ran = null;
    }
    code = newCode;
    madeBy = maker;
    soon();
  }

  function onToolInput(args, { partial }) {
    if (partial && call?.whole) return;
    // The final arguments replace the streamed preview, even when the host
    // omits a field it sent in a prefix. A prefix must never become executable.
    if (!partial && !call?.whole && code !== null && typeof args.screen !== 'string') {
      closeShared();
      host.replaceChildren();
      code = madeBy = ran = null;
    }
    call = { ...args, whole: !partial };
    // A call that carries the answer it shows (a show tool's `answer`) hands it over with its arguments.
    if (!partial && 'answer' in args) setAnswer(args.answer);
    if (typeof args.screen === 'string') show(args.screen, words.chat_maker ?? 'ai:chat');
    else if (!partial) { soon(); toolScreen = lookForScreenOfCalledTool() ?? toolScreen; }
    if (!partial && received) return resolveScreen();
  }

  // A request of the order that reads the screen a called tool declares (it has `list` and `page`).
  const pagedRule = request => Boolean(request?.list && request?.page);

  // The screen the tool this call runs declares for itself, read through the door while the call runs and held for the
  // order. One lookup per distinct tool; null when the call runs no tool or this tool was already looked up.
  function lookForScreenOfCalledTool() {
    const rule = (words.order ?? []).map(name => words[name]).find(pagedRule);
    const tool = rule && typeof call.screen !== 'string' && call.method === rule.method ? at(call, rule.tool_at) : null;
    if (typeof tool !== 'string' || !tool || tool === looked) return null;
    looked = tool;
    return screenOfTool(rule, tool);
  }

  // Answers { code, made_by } for the tool's own screen, or null when it declares none or its bytes do not match.
  async function screenOfTool(rule, tool) {
    try {
      const listed = await send(rule.list.method, asked(rule.list, { tool }));
      if (at(listed, rule.pages_at) == null) return null;
      const page = await send(rule.page.method, asked(rule.page, { tool, path: rule.entry }));
      const bytes = Uint8Array.from(win.atob(page.base64), char => char.charCodeAt(0));
      if (bytes.length !== page.total || bytesToHex(blake3(bytes)) !== page.blake3 || !String(page.content_type).startsWith('text/html')) {
        say(words.page_unmatched ?? 'This tool\'s screen did not match what the door said it was, so it was not shown.');
        return null;
      }
      return { code: new TextDecoder().decode(bytes), made_by: rule.made_by ?? 'tool:page' };
    } catch (error) {
      say(`${words.not_found ?? 'A kept screen could not be read:'} ${error?.message ?? error}`);
      return null;
    }
  }

  function setAnswer(next) {
    answer = next ?? null;
    for (const hear of hearers) hear(answer);
    updateShared({ answer });
  }

  async function onToolResult(result) {
    // A call that carried its answer (a show tool's) keeps it: its result carries nothing back, and an app may still
    // make one of its words (ChatGPT hands {text} as the output of a result with no structured answer).
    if (!(call && 'answer' in call)) setAnswer(result.structuredContent);
    text = (result.content ?? []).filter(block => typeof block?.text === 'string').map(block => block.text).join('\n');
    received = true;
    failed = result.isError === true;
    operationReply = result.structuredContent;
    operationProblem?.remove();
    operationProblem = null;
    if (!call?.whole) {
      // Some hosts supply only an answer. Show it without guessing a lookup
      // key, and allow a later complete input to select the actual screen.
      if (code === null && !tried) drawn();
      return;
    }
    return resolveScreen();
  }

  function resolveScreen() {
    // Match the receipt to the completed input even when the result arrived first.
    // A failed operation can still display its answer, but cannot change the saved view.
    if (!failed) {
      try { checkReply(call.method ?? call.operation, operationReply); }
      catch (error) {
        failed = true;
        operationProblem = say(`${words.refused ?? 'This did not work:'} ${error?.message ?? error}`);
      }
    }
    if (typeof call.screen === 'string' && !failed && forOperation()) return keep(call.screen);
    if (code === null && !tried) { tried = true; return tryInOrder(); }
  }

  async function keep(kept) {
    if (failed || !words.keep) return;
    const id = bytesToHex(blake3(new TextEncoder().encode(kept)));
    if (keep.done?.has(id)) return;
    (keep.done ??= new Set()).add(id);
    await send(words.keep.method, asked(words.keep, { id, for_operation: forOperation(), code: kept, made_by: madeBy })).catch(error => say(`${words.not_kept ?? 'This screen was not kept:'} ${error?.message ?? error}`));
  }

  async function tryInOrder(error = null) {
    // Outside an app (a page of its own) no request can be made, so none is tried.
    const order = win.parent === win ? [] : (error ? words.fix_order : null) ?? words.order ?? [];
    for (const name of order) {
      const request = words[name];
      if (!request) continue;
      // The called tool's own screen is read while the call runs; a fix asks for a new version, which a declared page is not.
      if (pagedRule(request)) {
        const own = error ? null : await toolScreen;
        if (own) { call = { ...call, whole: true }; show(own.code, own.made_by); return; }
        continue;
      }
      const values = { for_operation: forOperation(), answer: JSON.stringify(answer), error, code };
      const found = await send(request.method, asked(request, values)).then(reply => at(reply, request.code_at), error => {
        say(`${words.not_found ?? 'A kept screen could not be read:'} ${error?.message ?? error}`);
        return null;
      });
      const row = Array.isArray(found) ? found[0] : found;
      const written = typeof row === 'string' ? row : row?.code;
      if (typeof written === 'string' && written.trim()) {
        call = { ...call, whole: true };
        show(written, row?.made_by ?? name);
        if (request.keep_what_it_wrote) keep(written);
        return;
      }
    }
    if (code === null) drawn();
  }

  // The answer no screen came for, drawn as the shared designed view: the structured answer, else the result's words
  // (read as the value they hold when they are JSON).
  function drawn() {
    undraw?.();
    const box = doc.createElement('div');
    host.replaceChildren(box);
    undraw = drawAnswer(box, answer ?? valueOf(text));
    app.reportSize();
  }

  const valueOf = said => { try { return JSON.parse(said); } catch { return said || null; } };

  function screenError(message) {
    return say(message, words.fix ?? 'Fix', () => {
      const broken = code;
      closeShared();
      code = null;
      ran = null;
      tryInOrder(`${message}\n\n${broken}`);
    });
  }
  win.addEventListener('error', event => screenError(event.message));

  // Opened as a page (an answer's link, outside any app), the answer comes in the address's fragment, under the name the
  // words give (`fragment_answer`), as base64url JSON. With no app there is nothing to ask, so the answer is drawn as the
  // shared view of a value.
  const carried = words.fragment_answer && new URLSearchParams(win.location.hash.slice(1)).get(words.fragment_answer);
  if (carried) {
    try {
      const json = new TextDecoder().decode(Uint8Array.from(win.atob(carried.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
      call = { whole: true };
      tried = true;
      onToolResult({ structuredContent: JSON.parse(json), content: [] }).then(() => tryInOrder());
    } catch { host.textContent = words.unreadable ?? 'This link holds no answer that can be read.'; }
  }

  return { app, current: () => ({ code, answer, madeBy }) };
}
