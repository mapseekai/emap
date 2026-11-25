import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const examplesPrefix = '/mapseekai/emap/examples/';
const mimeTypes = new Map(Object.entries({
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
}));

export async function digestFile(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}

export async function serveBenchmarkExamples(port, getDirectory, extraFiles = new Map()) {
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      let file = extraFiles.get(pathname);
      if (!file) {
        if (!pathname.startsWith(examplesPrefix)) {
          response.writeHead(404).end();
          return;
        }
        const root = getDirectory();
        file = resolve(root, pathname.slice(examplesPrefix.length));
        const local = relative(root, file);
        if (local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) {
          response.writeHead(404).end();
          return;
        }
        if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
      }
      const content = await readFile(file);
      response.setHeader('Content-Type', mimeTypes.get(extname(file)) ?? 'application/octet-stream');
      response.end(content);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', accept);
  });
  return server;
}
