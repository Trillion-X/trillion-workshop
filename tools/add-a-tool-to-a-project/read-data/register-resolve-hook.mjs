// tools/add-a-tool-to-a-project/read-data/register-resolve-hook.mjs: `node --import <this file>` (or NODE_OPTIONS) before a
// project's server or script loads its copies natively, so Node finds each copy's import name at its record line's `at`
// (read-data/resolve-hook.mjs).
import { register } from 'node:module';

register('./resolve-hook.mjs', import.meta.url);
