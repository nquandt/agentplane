/**
 * The web app: the files of `web/dist`, with a fallback to `index.html` for the paths of the single-page app.
 * The API paths (`/v1/*`, `/healthz`, `/config.json`) never come here.
 */
import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";

/** MSAL signs in through login.microsoftonline.com (redirects, and an iframe for a silent token). */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' https://login.microsoftonline.com",
  "frame-src https://login.microsoftonline.com",
  "form-action 'self' https://login.microsoftonline.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
].join("; ");

/** The headers on every answer. */
export function securityHeaders(headers: Headers, html: boolean) {
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  if (html) {
    headers.set("content-security-policy", CONTENT_SECURITY_POLICY);
    headers.set("x-frame-options", "DENY");
  }
}

export function webHandler(dir: string): (request: Request) => Promise<Response> {
  const root = resolve(dir);
  const index = join(root, "index.html");

  const file = (path: string, cache: string) => {
    const headers = new Headers({ "cache-control": cache });
    const body = Bun.file(path);
    if (body.type) headers.set("content-type", body.type);
    securityHeaders(headers, path.endsWith(".html"));
    return new Response(body, { headers });
  };

  return async (request) => {
    if (!existsSync(index)) {
      const headers = new Headers({ "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      securityHeaders(headers, false);
      return new Response(`The web app is not built. Run "cd web && bun install && bun run build", or set AGENTPLANE_WEB_DIR.\n`, { status: 404, headers });
    }
    const url = new URL(request.url);
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return new Response("bad path", { status: 400 });
    }
    const target = resolve(root, `.${sep}${normalize(path)}`);
    if ((target === root || target.startsWith(root + sep)) && target !== root && existsSync(target) && statSync(target).isFile()) {
      // Vite puts a hash in the names under assets/: they never change.
      const cache = path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
      return file(target, cache);
    }
    // A path of the app (for example /chats/cnv_1): the app reads it. A missing file with an extension is a 404.
    if (/\.[a-z0-9]+$/i.test(path)) return new Response("not found", { status: 404 });
    return file(index, "no-cache");
  };
}
