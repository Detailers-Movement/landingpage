#!/usr/bin/env node
/*
 * Local preview:
 *   http://localhost:8000  the landing pages in sites/
 *   http://localhost:8787  the Worker, using the token in worker/.dev.vars (real GoHighLevel!)
 * On localhost the form posts to the local Worker. Stop with Ctrl+C.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PATHS, bold, cyan, dim, fail, findOuterCopy, listPages, readDevVars, runInOuterCopy, warn, wrangler } from './lib.mjs';

const outer = findOuterCopy();
if (outer) runInOuterCopy(outer, 'dev.mjs');

const PORT = 8000;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
};

if (!readDevVars().GHL_TOKEN) warn('Chưa có token trong worker/.dev.vars: chạy "npm run setup -- --no-deploy" trước.');

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = path.join(PATHS.sites, urlPath);
  if (file !== PATHS.sites && !file.startsWith(PATHS.sites + path.sep)) return void res.writeHead(403).end();
  if (existsSync(file) && statSync(file).isDirectory()) {
    if (!urlPath.endsWith('/')) return void res.writeHead(301, { Location: `${urlPath}/` }).end();
    file = path.join(file, 'index.html');
  }
  if (!existsSync(file)) return void res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
server.on('error', (err) => fail(`Không mở được cổng ${PORT}: ${err.message}`));
server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n${bold('Landing pages')}  ${cyan(`http://localhost:${PORT}/`)}`);
  for (const name of listPages()) console.log(`  ${cyan(`http://localhost:${PORT}/${name}/`)}`);
  console.log(dim('Form gửi lead THẬT vào GoHighLevel. Tên test nên bắt đầu bằng "test".\n'));
});

const worker = wrangler(['dev', '--config', PATHS.toml, '--port', '8787', '--ip', '127.0.0.1']);
const stop = () => {
  server.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
worker.then(stop);
