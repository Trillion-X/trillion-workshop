import { spawnSync } from 'node:child_process';

// Git rewrites HTTPS URLs by prefix. Check the complete destination and repository command again before using a key.
const args = process.argv.slice(2);
const command = args.at(-1);
const destination = args.at(-2);
const options = args.slice(0, -2);
if (options[0] === '-o' && options[1] === 'SendEnv=GIT_PROTOCOL') options.splice(0, 2);

const routes = JSON.parse(process.env.WORKSHOP_GIT_SSH_ROUTES ?? '[]');
const route = routes.find(({ endpoint }) => {
  const { username, hostname, port, pathname } = new URL(endpoint);
  return destination === `${username}@${hostname}` &&
    (port ? options.length === 2 && options[0] === '-p' && options[1] === port : options.length === 0) &&
    (command === `git-upload-pack '${pathname}'` || command === `git-receive-pack '${pathname}'`);
});
if (!route) {
  process.stderr.write('No Git SSH key is configured for this exact repository.\n');
  process.exit(1);
}

const { WORKSHOP_GIT_LOGINS: _https, WORKSHOP_GIT_SSH_ROUTES: _routes, ...env } = process.env;
const result = spawnSync('ssh', [
  '-F', '/dev/null',
  '-o', 'BatchMode=yes',
  '-o', 'ForwardAgent=no',
  '-o', 'PreferredAuthentications=publickey',
  '-o', 'IdentityFile=none',
  '-o', `IdentityAgent=${route.socket}`,
  '-o', 'StrictHostKeyChecking=yes',
  '-o', 'GlobalKnownHostsFile=/dev/null',
  '-o', `UserKnownHostsFile=${route.knownHosts}`,
  '-o', 'SendEnv=GIT_PROTOCOL',
  ...options, '--', destination, command,
], { env, stdio: 'inherit' });
process.exit(result.status ?? 1);
