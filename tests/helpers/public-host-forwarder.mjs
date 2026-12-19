import { createServer, request as httpRequest } from 'node:http';

/**
 * MCP admits only the configured public Host. A loopback test host is reached through this forwarder, which presents that
 * Host (and the matching Origin) only for requests addressed to the forwarder itself. A Host or Origin a test sets on
 * purpose, such as a spoofed one, passes through unchanged so the product's admission must reject it.
 */
export async function startPublicHostForwarder({ upstreamPort, publicAuthority }) {
  let authority = '';
  const server = createServer((incoming, outgoing) => {
    const headers = { ...incoming.headers };
    if (headers.host === authority) {
      headers.host = publicAuthority;
      if (headers.origin === `http://${authority}`) headers.origin = `http://${publicAuthority}`;
    }
    const upstream = httpRequest(
      { host: '127.0.0.1', port: upstreamPort, path: incoming.url, method: incoming.method, headers },
      response => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    upstream.on('error', () => outgoing.destroy());
    outgoing.on('close', () => upstream.destroy());
    incoming.pipe(upstream);
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      authority = `127.0.0.1:${server.address().port}`;
      resolveListen();
    });
  });
  return {
    authority,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
