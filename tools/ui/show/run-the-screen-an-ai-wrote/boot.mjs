// The page's start: its own words (the JSON beside the screen), the AI app's bridge and the shared view an answer with no
// screen is drawn as, handed to the runner.
import { connectToAiApp } from '../ai-app-bridge/ai-app-bridge.mjs';
import { drawTheAnswer } from './draw-the-answer.tsx';
import { runScreens } from './runner.mjs';

const words = (() => { try { return JSON.parse(document.getElementById('screen-words')?.textContent || '{}'); } catch { return {}; } })();
runScreens(window, { words, drawAnswer: drawTheAnswer, connect: hearing => connectToAiApp(window, { appName: 'screen', ...hearing }) });
