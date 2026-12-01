/**
 * Self-hosted Excalidraw: serves the built app and the projects API.
 *
 *   HOST          bind address (default 127.0.0.1)
 *   PORT          port (default 8810)
 *   STATIC_DIR    built app (default excalidraw-app/build)
 *   DATA_DIR      where projects are saved (default ./selfhost-data)
 *   ALLOWED_HOSTS comma-separated host names the server answers to;
 *                 localhost and 127.0.0.1 are always allowed
 *
 * Run with `bun selfhost/server.ts` (or any Node that runs TypeScript).
 */

import { createReadStream, promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  InvalidInputError,
  NotFoundError,
  ProjectStore,
  RevisionConflictError,
} from "./projectStore";

const MAX_BODY_BYTES = 100 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".map": "application/json",
  ".wasm": "application/wasm",
};

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

const sendJSON = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
};

const readBody = async (req: http.IncomingMessage): Promise<any> => {
  // A JSON content type makes browsers send a CORS preflight, which this
  // server never approves, so other websites can't write here.
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    throw new HttpError(415, "send JSON with content-type application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "request body too large");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
};

export const createApp = (opts: {
  store: ProjectStore;
  staticDir: string;
  allowedHosts: string[];
}) => {
  const allowedHosts = new Set([
    "localhost",
    "127.0.0.1",
    "[::1]",
    ...opts.allowedHosts,
  ]);
  const staticRoot = path.resolve(opts.staticDir);

  const handleApi = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parts: string[],
  ) => {
    const { store } = opts;
    const method = req.method ?? "GET";
    const [, , id, sub, action] = parts; // ["api", "projects", id, sub, action]

    if (parts[1] === "health" && parts.length === 2) {
      return sendJSON(res, 200, { ok: true });
    }
    if (parts[1] !== "projects") {
      throw new HttpError(404, "not found");
    }

    if (!id && parts.length === 2) {
      if (method === "GET") {
        return sendJSON(res, 200, { projects: await store.list() });
      }
      if (method === "POST") {
        return sendJSON(res, 201, await store.create(await readBody(req)));
      }
    } else if (id && !sub && parts.length === 3) {
      if (method === "GET") {
        return sendJSON(res, 200, await store.get(id));
      }
      if (method === "PATCH") {
        return sendJSON(res, 200, await store.update(id, await readBody(req)));
      }
      if (method === "DELETE") {
        await store.remove(id);
        return sendJSON(res, 200, { ok: true });
      }
    } else if (id && sub === "scene" && parts.length === 4) {
      if (method === "GET") {
        const { meta, scene } = await store.getScene(id);
        return sendJSON(res, 200, { project: meta, scene });
      }
      if (method === "PUT") {
        return sendJSON(
          res,
          200,
          await store.putScene(id, await readBody(req)),
        );
      }
    } else if (id && sub === "elements" && method === "POST") {
      if (parts.length === 4) {
        return sendJSON(
          res,
          200,
          await store.addElements(id, await readBody(req)),
        );
      }
      if (parts.length === 5 && action === "delete") {
        return sendJSON(
          res,
          200,
          await store.deleteElements(id, await readBody(req)),
        );
      }
    }
    throw new HttpError(
      parts.length <= 5 ? 405 : 404,
      `${method} not supported here`,
    );
  };

  const serveStatic = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      throw new HttpError(405, "method not allowed");
    }
    let file = path.join(staticRoot, path.normalize(pathname));
    if (!file.startsWith(staticRoot)) {
      throw new HttpError(404, "not found");
    }
    let stat = await fs.stat(file).catch(() => null);
    if (stat?.isDirectory()) {
      file = path.join(file, "index.html");
      stat = await fs.stat(file).catch(() => null);
    }
    if (!stat) {
      // unknown paths without an extension are app routes
      if (path.extname(pathname)) {
        throw new HttpError(404, "not found");
      }
      file = path.join(staticRoot, "index.html");
      stat = await fs.stat(file).catch(() => null);
      if (!stat) {
        throw new HttpError(404, "app is not built");
      }
    }
    const relative = path.relative(staticRoot, file);
    const immutable = relative.startsWith(`assets${path.sep}`);
    res.writeHead(200, {
      "content-type":
        MIME_TYPES[path.extname(file).toLowerCase()] ??
        "application/octet-stream",
      "content-length": stat.size,
      "cache-control": immutable
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    });
    if (req.method === "HEAD") {
      return res.end();
    }
    createReadStream(file).pipe(res);
  };

  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const hostHeader = req.headers.host ?? "";
      let hostname = "";
      try {
        hostname = new URL(`http://${hostHeader}`).hostname;
      } catch {
        // stays empty and is refused below
      }
      if (!allowedHosts.has(hostname)) {
        throw new HttpError(403, `host ${hostname || "?"} is not allowed`);
      }

      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      const parts = decodeURIComponent(pathname).split("/").filter(Boolean);
      if (parts[0] === "api") {
        await handleApi(req, res, parts);
      } else {
        await serveStatic(req, res, decodeURIComponent(pathname));
      }
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        sendJSON(res, error.status, { error: error.message });
      } else if (error instanceof NotFoundError) {
        sendJSON(res, 404, { error: error.message });
      } else if (error instanceof InvalidInputError) {
        sendJSON(res, 400, { error: error.message });
      } else if (error instanceof RevisionConflictError) {
        sendJSON(res, 409, {
          error: error.message,
          revision: error.revision,
        });
      } else {
        console.error(error);
        sendJSON(res, 500, { error: "internal error" });
      }
    }
  };
};

const isMain = () => {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entry.endsWith(path.join("selfhost", "server.ts"));
};

if (isMain()) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 8810);
  const repoRoot = path.resolve(__dirname, "..");
  const staticDir =
    process.env.STATIC_DIR || path.join(repoRoot, "excalidraw-app", "build");
  const dataDir = process.env.DATA_DIR || path.join(repoRoot, "selfhost-data");
  const allowedHosts = (process.env.ALLOWED_HOSTS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  const server = http.createServer(
    createApp({ store: new ProjectStore(dataDir), staticDir, allowedHosts }),
  );
  server.listen(port, host, () => {
    // eslint-disable-next-line no-console
    console.log(
      `excalidraw selfhost on http://${host}:${port} (data: ${dataDir}, app: ${staticDir})`,
    );
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
