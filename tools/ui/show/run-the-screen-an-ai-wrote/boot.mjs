// The page's start: its own words (the JSON beside the screen), the AI app's bridge and the shared view an answer with no
// screen is drawn as, handed to the runner.
import { finishedRun } from '../../../say-why-a-call-failed/show/workspace/finished-run.mjs';
import { connectToAiApp } from '../ai-app-bridge/ai-app-bridge.mjs';
import { drawTheAnswer } from './draw-the-answer.tsx';
import { runScreens } from './runner.mjs';

const words = (() => { try { return JSON.parse(document.getElementById('screen-words')?.textContent || '{}'); } catch { return {}; } })();
// An app may deliver a failed operation in a successful tools/call result.
function checkReply(method, reply) {
  return method === 'tools:run' && typeof reply?.tool === 'string' && 'exit_code' in reply
    ? finishedRun(reply) : reply;
}

runScreens(window, { words, checkReply, drawAnswer: drawTheAnswer, connect: hearing => connectToAiApp(window, { appName: 'screen', ...hearing }) });
