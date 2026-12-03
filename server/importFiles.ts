// Keeps the original files of an import in the project folder "land portal data", one sub-folder per import batch:
//
//   land portal data/<batch id>/<file name>.csv
//   land portal data/<batch id>/manifest.json     (the column mapping of each file, written last)
//
// A browser cannot write to a folder on disk, so the development server does it (see vite.config.ts). The browser
// code that talks to it is src/lib/importFiles.ts. Nothing here runs in a production build.
//
// What it accepts, and nothing else:
//   PUT /<batch id>/<file name>     save a file (a .csv, or manifest.json)
//   GET /<batch id>                 list the files of a batch
//   GET /<batch id>/<file name>     read one back
// The batch id must be a UUID and the file name must be a plain name (no folders), so a request can never reach outside
// the folder. Requests must carry the header X-NextCrest-Import: 1 and, when the browser sends an Origin, it must be
// this server's own, so another website cannot write into the folder through the visitor's browser.

import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const MAX_IMPORT_FILE_BYTES = 250 * 1024 * 1024; // one purchase file; the app accepts up to 50 MB each, this leaves room

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._ ()+,-]{0,200}$/;

/** True for a file this folder may hold: a plain .csv name, or manifest.json. Never a path. */
export function isStorableFileName(name: string): boolean {
  if (!PLAIN_NAME.test(name) || name.includes('..')) return false;
  return name === 'manifest.json' || name.toLowerCase().endsWith('.csv');
}

class TooLargeError extends Error {}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export function createImportFilesHandler(rootDir: string, maxBytes: number = MAX_IMPORT_FILE_BYTES) {
  const root = path.resolve(rootDir);

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (req.headers['x-nextcrest-import'] !== '1') return sendJson(res, 403, { success: false, message: 'Not allowed' });
      const origin = req.headers.origin;
      if (origin) {
        let host: string | null = null;
        try {
          host = new URL(origin).host;
        } catch {
          host = null;
        }
        if (host !== req.headers.host) return sendJson(res, 403, { success: false, message: 'Not allowed' });
      }

      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://localhost');
      let parts: string[];
      try {
        parts = url.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
      } catch {
        return sendJson(res, 400, { success: false, message: 'Bad path' });
      }
      const [batchId, name, ...extra] = parts;
      if (!batchId || !UUID.test(batchId) || extra.length > 0) return sendJson(res, 400, { success: false, message: 'Bad path' });
      const dir = path.join(root, batchId.toLowerCase());

      if (name === undefined) {
        if (method !== 'GET') return sendJson(res, 405, { success: false, message: 'Method not allowed' });
        if (!fs.existsSync(dir)) return sendJson(res, 200, { files: [] });
        const files = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && isStorableFileName(entry.name))
          .map((entry) => ({ name: entry.name, size: fs.statSync(path.join(dir, entry.name)).size }));
        return sendJson(res, 200, { files });
      }

      if (!isStorableFileName(name)) return sendJson(res, 400, { success: false, message: 'Bad file name' });
      const target = path.join(dir, name);
      if (path.dirname(target) !== dir) return sendJson(res, 400, { success: false, message: 'Bad file name' });

      if (method === 'GET') {
        if (!fs.existsSync(target)) return sendJson(res, 404, { success: false, message: 'Not found' });
        res.statusCode = 200;
        res.setHeader('Content-Type', name === 'manifest.json' ? 'application/json' : 'text/csv; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        await pipeline(fs.createReadStream(target), res);
        return;
      }

      if (method === 'PUT') {
        fs.mkdirSync(dir, { recursive: true });
        const partial = `${target}.part`;
        let size = 0;
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            size += chunk.length;
            if (size > maxBytes) done(new TooLargeError());
            else done(null, chunk);
          },
        });
        try {
          await pipeline(req, counter, fs.createWriteStream(partial));
        } catch (error) {
          fs.rmSync(partial, { force: true });
          if (error instanceof TooLargeError) return sendJson(res, 413, { success: false, message: 'File too large' });
          throw error;
        }
        fs.renameSync(partial, target);
        return sendJson(res, 200, { success: true, name, size });
      }

      return sendJson(res, 405, { success: false, message: 'Method not allowed' });
    } catch {
      if (!res.headersSent) sendJson(res, 500, { success: false, message: 'The file could not be handled' });
      else res.end();
    }
  };
}
