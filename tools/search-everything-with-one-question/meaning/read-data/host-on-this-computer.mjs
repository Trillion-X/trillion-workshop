// tools/search-everything-with-one-question/meaning/read-data/host-on-this-computer.mjs
//
// The host a direct run on a computer with the code gets (no engine parent): `run(tool, input, { pin })` is one
// `{cli} run-a-tool` of another tool (cli: the command the person installed, named by the caller as door-op.mjs takes it), met at the computer `pin` names (the one whose vault holds that database's
// connection). The answer is the tool's result; a failed run throws its own error text. No value of a key passes here.
import { spawn } from 'node:child_process';

export function hostOnThisComputer({ cli, timeoutSeconds = 120 } = {}) {
  if (typeof cli !== 'string' || !cli) throw new Error('Name the command the person installed as cli (the one that runs run-a-tool).');
  const command = cli;
  return {
    run: (tool, input, { pin } = {}) => new Promise((resolve, reject) => {
      const args = ['run-a-tool', tool, '-', '--timeout', String(timeoutSeconds), ...(pin ? ['--pin', pin] : [])];
      const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.stderr.on('data', chunk => { err += chunk; });
      child.on('error', reject);
      child.on('close', () => {
        const start = out.indexOf('{');
        let answer;
        try { answer = JSON.parse(out.slice(start)); } catch { return reject(new Error(`${tool} gave no answer: ${(err || out).trim().slice(0, 300)}`)); }
        if (answer.error !== undefined || (answer.exit_code !== undefined && answer.exit_code !== 0)) return reject(new Error(`${tool}: ${typeof answer.error === 'string' ? answer.error : JSON.stringify(answer.error ?? answer).slice(0, 300)}`));
        resolve(answer.result ?? answer);
      });
      // A command that ends before reading its input closes the pipe: its own answer (or exit) is the result, not an EPIPE crash.
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(input));
    }),
  };
}
