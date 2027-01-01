// In-memory stand-in for the parts of @vercel/blob the app uses (put, get,
// list, del), for tests and for trying the Library locally.
export function createFakeBlob() {
  const files = new Map();
  const urlFor = (pathname) => `https://fake-store.private.blob.vercel-storage.com/${pathname}`;
  const pathOf = (target) =>
    target.startsWith("https://") ? decodeURIComponent(new URL(target).pathname.slice(1)) : target;
  const info = (pathname) => {
    const f = files.get(pathname);
    return { pathname, url: urlFor(pathname), downloadUrl: urlFor(pathname), size: f.data.length, uploadedAt: f.uploadedAt, etag: "fake" };
  };

  return {
    files,
    async put(pathname, body, options = {}) {
      if (options.access !== "private") throw new Error("This store is private.");
      if (files.has(pathname) && !options.allowOverwrite) throw new Error(`This blob already exists: ${pathname}`);
      let data;
      if (typeof body === "string") data = new TextEncoder().encode(body);
      else if (body instanceof ArrayBuffer) data = new Uint8Array(body);
      else if (ArrayBuffer.isView(body)) data = new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice();
      else throw new Error("Unsupported body");
      files.set(pathname, { data, contentType: options.contentType || "application/octet-stream", uploadedAt: new Date() });
      return { url: urlFor(pathname), pathname, contentType: options.contentType };
    },
    async get(target) {
      const pathname = pathOf(target);
      const f = files.get(pathname);
      if (!f) return null;
      return {
        statusCode: 200,
        blob: { pathname, contentType: f.contentType, size: f.data.length },
        stream: new Blob([f.data]).stream(),
      };
    },
    async list({ prefix = "", mode = "expanded" } = {}) {
      const matching = [...files.keys()].filter((p) => p.startsWith(prefix)).sort();
      if (mode === "folded") {
        const folders = new Set();
        const direct = [];
        for (const p of matching) {
          const rest = p.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash >= 0) folders.add(prefix + rest.slice(0, slash + 1));
          else direct.push(p);
        }
        return { blobs: direct.map(info), folders: [...folders], hasMore: false };
      }
      return { blobs: matching.map(info), hasMore: false };
    },
    async del(target) {
      for (const t of [].concat(target)) files.delete(pathOf(t));
    },
  };
}
