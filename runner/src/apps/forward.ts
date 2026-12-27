// Runs inside the containers of the test environment, which have no network: they meet on a Unix socket of a shared
// directory. `forward.js <from> <to>`, where each is a port of localhost or the path of a socket.
import { chmodSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';

const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error('Expected two ports or paths');
const isPort = (value: string) => /^\d+$/.test(value);

const server = createServer({ allowHalfOpen: true }, (incoming) => {
  const outgoing = connect(isPort(to) ? { host: 'localhost', port: Number(to), allowHalfOpen: true } : { path: to, allowHalfOpen: true });
  const stop = () => { incoming.destroy(); outgoing.destroy(); };
  for (const socket of [incoming, outgoing]) socket.on('error', stop).on('close', stop);
  incoming.pipe(outgoing).pipe(incoming);
});
if (isPort(from)) server.listen(Number(from));
else {
  rmSync(from, { force: true });
  // The web server reads it through the group of the service.
  server.listen(from, () => chmodSync(from, 0o660));
}
