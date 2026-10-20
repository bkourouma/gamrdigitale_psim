// Simule une montre SeTracker : node scripts/sim-watch.ts <hote> <port> <imei> [sos]
import { connect } from 'node:net';

const [host = '127.0.0.1', port = '9030', imei = '8800000015', mode = 'position'] = process.argv.slice(2);
const frame = (content: string) => `[3G*${imei}*${content.length.toString(16).padStart(4, '0')}*${content}]`;
const d = new Date();
const p = (n: number) => String(n).padStart(2, '0');
const stamp = `${p(d.getUTCDate())}${p(d.getUTCMonth() + 1)}${p(d.getUTCFullYear() % 100)},${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
const fix = (cmd: string, status: string) => `${cmd},${stamp},A,5.345300,N,4.024400,W,0.00,0,0,8,100,80,0,0,${status},7,0,460,0,9360,4073,0`;

const socket = connect(Number(port), host, () => {
  socket.write(frame('LK,0,0,80'));
  socket.write(frame(fix('UD', '00000000')));
  if (mode === 'sos') socket.write(frame(fix('AL', '00010000')));
  setTimeout(() => socket.end(), 500);
});
socket.setEncoding('latin1').on('data', (s: string) => console.log('<-', s));
socket.on('error', (e) => console.error('erreur :', e.message));
