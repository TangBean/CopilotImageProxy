import { randomInt } from 'node:crypto';
import { once } from 'node:events';

export async function listen(t, server) {
  // Windows may assign a low ephemeral port that fetch rejects as a "bad port".
  for (let attempt = 0; ; attempt++) {
    server.listen(randomInt(16384, 49152), '127.0.0.1');
    try {
      await once(server, 'listening');
      break;
    } catch (error) {
      if (attempt >= 5 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${server.address().port}`;
}
