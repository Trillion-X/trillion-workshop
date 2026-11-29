import { once } from 'node:events';
import { request } from 'node:http';
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import ssh2 from 'ssh2';

// Git rewrites URLs by prefix. Verify the whole destination and repository command before requesting its key.
const args = process.argv.slice(2);
const command = args.at(-1);
const destination = args.at(-2);
const options = args.slice(0, -2);
if (options[0] === '-o' && options[1] === 'SendEnv=GIT_PROTOCOL') options.splice(0, 2);
const routes = JSON.parse(process.env.WORKSHOP_GIT_SSH_ROUTES ?? '[]');
const route = routes.find(endpoint => {
  const { username, hostname, port, pathname } = new URL(endpoint);
  return destination === `${username}@${hostname}` &&
    (port ? options.length === 2 && options[0] === '-p' && options[1] === port : options.length === 0) &&
    (command === `git-upload-pack '${pathname}'` || command === `git-receive-pack '${pathname}'`);
});

async function loginFor(endpoint) {
  const carry = new Socket({ fd: 3, readable: true, writable: true });
  const reply = createInterface({ input: carry });
  try {
    const line = once(reply, 'line', { signal: AbortSignal.timeout(5000) });
    carry.write(endpoint + '\n');
    const [text] = await line;
    const login = JSON.parse(text);
    if (login?.endpoint !== endpoint) throw new Error('The Git launcher has no key for this repository.');
    return login;
  } finally {
    reply.close();
    carry.destroy();
  }
}

/** Use the engine's bounded CONNECT route when present, without asking for new network permissions. */
function connectThroughProxy(proxy, host, port) {
  const address = new URL(proxy);
  if (address.protocol !== 'http:' || address.username || address.password) {
    throw new Error('Git SSH needs an HTTP CONNECT proxy.');
  }
  return new Promise((resolve, reject) => {
    const target = `${host}:${port}`;
    const connect = request({
      hostname: address.hostname, port: address.port || 80, method: 'CONNECT', path: target,
      headers: { Host: target }, timeout: 10000,
    });
    connect.once('connect', (reply, socket, head) => {
      if (reply.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`The run's proxy refused the Git SSH host (HTTP ${reply.statusCode}).`));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    connect.once('error', reject);
    connect.once('timeout', () => connect.destroy(new Error('The Git SSH proxy timed out.')));
    connect.end();
  });
}

async function run() {
  if (!route) throw new Error('No Git SSH key is configured for this exact repository.');
  const { hostname: host, port, username } = new URL(route);
  const login = await loginFor(route);
  const hostKey = Buffer.from(login.host_key.split(' ')[1], 'base64');
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  const socket = proxy ? await connectThroughProxy(proxy, host, port || 22) : undefined;
  const client = new ssh2.Client();
  try {
    return await new Promise((resolve, reject) => {
      client.once('error', reject);
      client.once('close', () => reject(new Error('Git SSH closed before the remote command answered.')));
      client.once('ready', () => {
        const protocol = process.env.GIT_PROTOCOL;
        client.exec(command, protocol ? { env: { GIT_PROTOCOL: protocol } } : {}, (error, channel) => {
          if (error) { reject(error); return; }
          channel.once('error', reject);
          process.stdin.pipe(channel);
          channel.pipe(process.stdout, { end: false });
          channel.stderr.pipe(process.stderr, { end: false });
          channel.once('close', code => {
            process.stdin.unpipe(channel);
            process.stdin.pause();
            resolve(Number.isInteger(code) ? code : 1);
          });
        });
      });
      client.connect({
        host, port: Number(port || 22), username, sock: socket, privateKey: login.private_key,
        algorithms: { serverHostKey: ['ssh-ed25519'] },
        hostVerifier: key => hostKey.equals(key),
        readyTimeout: 15000,
        keepaliveInterval: 25000,
      });
    });
  } finally {
    client.end();
  }
}

try {
  process.exitCode = await run();
} catch (error) {
  process.stderr.write(`Git SSH: ${error.message}\n`);
  process.exitCode = 1;
}
