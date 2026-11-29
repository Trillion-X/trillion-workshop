import { readFileSync } from 'node:fs';

// Git invokes this helper with get, store, or erase. The vault owns storage.
if (process.argv[2] === 'get') {
  const fields = Object.fromEntries(readFileSync(0, 'utf8').split('\n').flatMap(line => {
    const at = line.indexOf('=');
    return at < 0 ? [] : [[line.slice(0, at), line.slice(at + 1)]];
  }));
  if (fields.protocol === 'https' && fields.host && fields.path) {
    const requested = `https://${fields.host}/${fields.path}`;
    const login = JSON.parse(process.env.WORKSHOP_GIT_LOGINS ?? '[]').find(entry => entry.repo === requested);
    if (login) process.stdout.write(`username=${login.username}\npassword=${login.password}\n\n`);
  }
}
