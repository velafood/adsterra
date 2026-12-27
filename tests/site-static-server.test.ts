import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { startStaticServer, type StaticServer } from "../src/site/static-server.js";
import { cleanupDir, makeTempDir, writeText } from "./site-helpers.js";

let root: string;
let server: StaticServer | undefined;

beforeEach(() => {
  root = makeTempDir("adsterra-static-server-");
  writeText(root, "public/index.html", "<h1>Home</h1>");
  writeText(root, "public/posts/hello/index.html", "<h1>Post</h1>");
  writeText(root, "public/styles.css", "body { color: red; }");
  writeText(root, "public/robots.txt", "User-agent: *\nAllow: /\n");
  writeText(root, "secret.txt", "top secret");
});

afterEach(async () => {
  if (server) {
    await server.close();
    server = undefined;
  }
  cleanupDir(root);
});

describe("startStaticServer", () => {
  it("serves index files, directory routes, and static assets with proper content types", async () => {
    server = await startStaticServer(path.join(root, "public"));
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const home = await fetch(`${server.url}/`);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/html");
    expect(await home.text()).toBe("<h1>Home</h1>");
    expect(home.headers.get("cache-control")).toBe("no-store");

    const post = await fetch(`${server.url}/posts/hello/`);
    expect(post.status).toBe(200);
    expect(await post.text()).toBe("<h1>Post</h1>");

    // Directory without trailing slash.
    const postNoSlash = await fetch(`${server.url}/posts/hello`);
    expect(postNoSlash.status).toBe(200);
    expect(await postNoSlash.text()).toBe("<h1>Post</h1>");

    const css = await fetch(`${server.url}/styles.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(await css.text()).toContain("color: red");

    const robots = await fetch(`${server.url}/robots.txt`);
    expect(robots.status).toBe(200);
    expect(robots.headers.get("content-type")).toContain("text/plain");
  });

  it("returns 404 for missing paths, 405 for non-GET/HEAD, and blocks traversal", async () => {
    server = await startStaticServer(path.join(root, "public"));

    expect((await fetch(`${server.url}/missing.html`)).status).toBe(404);

    const post = await fetch(`${server.url}/`, { method: "POST" });
    expect(post.status).toBe(405);

    const head = await fetch(`${server.url}/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    // Encoded traversal must not leak files outside the static root.
    const traversal = await fetch(`${server.url}/%2e%2e%2fsecret.txt`);
    expect([403, 404]).toContain(traversal.status);
    expect(await traversal.text()).not.toContain("top secret");

    // Query strings are ignored for file lookup.
    const withQuery = await fetch(`${server.url}/styles.css?v=123`);
    expect(withQuery.status).toBe(200);
  });

  it("rejects a missing root directory", async () => {
    await expect(startStaticServer(path.join(root, "does-not-exist"))).rejects.toThrow(
      /Static root does not exist/,
    );
  });
});
