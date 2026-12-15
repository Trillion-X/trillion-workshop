// Test-only implementation of the existing inspector's JSON protocol for actual Linux child processes.
// Production uses running-programs/read-data/mac-process-inspection.py; these tests do not prove macOS adoption.
import { readFileSync, readdirSync } from 'node:fs';

function row(pid) {
  const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
  return { pid: Number(pid), parent: Number(fields[1]), group: Number(fields[2]), sid: Number(fields[3]),
    birth: [Number(fields[19]), 0], started: `linux-start-ticks:${fields[19]}`, status: fields[0] };
}
const rows = () => readdirSync('/proc').filter(value => /^\d+$/.test(value)).flatMap(pid => {
  try { return [row(pid)]; } catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return []; throw error; }
});
const sameBirth = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const operation = process.argv[2];
let result;
try {
  if (operation === 'session-baseline') result = rows().map(({ pid, birth }) => ({ pid, birth }));
  else if (operation === 'group-ancestors') { const value = row(process.argv[3]); result = [value]; }
  else if (operation === 'member') {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    const current = row(request.pid);
    result = current.sid === request.sid && sameBirth(current.birth, request.birth);
  } else if (operation === 'session-absent') {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    if (process.env.NATIVE_INSPECTION_UNKNOWN) throw new Error('The original session inspection is unavailable.');
    if (process.env.NATIVE_INSPECTION_REUSED) throw new Error('The session ID now has a different process incarnation.');
    const current = rows(), anchor = current.find(value => value.pid === request.sid);
    if (anchor && !sameBirth(anchor.birth, request.anchor_birth)) throw new Error('The session ID now has a different process incarnation.');
    result = !current.some(value => value.sid === request.sid && value.status !== 'Z');
  } else throw new Error('Unsupported test inspector operation.');
  process.stdout.write(JSON.stringify(result));
} catch (error) { process.stderr.write(error.message); process.exitCode = 2; }
