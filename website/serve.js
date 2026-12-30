"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { output } = require("./build");
const base = "/EmberProbe-MCU-Flash-Debug/";

const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".png": "image/png",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".mp4": "video/mp4",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml",
    ".json": "application/json"
};

function createSiteServer(directory = output) {
    const root = fs.realpathSync(directory);
    return http.createServer((request, response) => {
        const incoming = request.url.split("?")[0];
        if (incoming === "/" || incoming === base.slice(0, -1)) {
            response.writeHead(302, { location: base }).end();
            return;
        }
        if (!incoming.startsWith(base)) return response.writeHead(404).end();
        let relative;
        try {
            relative = decodeURIComponent(incoming.slice(base.length));
            if (relative.includes("\0")) throw new URIError();
        } catch {
            return response.writeHead(400).end();
        }
        let file, size;
        try {
            if (!relative || relative.endsWith("/")) relative += "index.html";
            file = fs.realpathSync(path.resolve(root, relative));
            if (!file.startsWith(root + path.sep)) return response.writeHead(404).end();
            const stat = fs.statSync(file);
            if (!stat.isFile()) return response.writeHead(404).end();
            size = stat.size;
        } catch {
            return response.writeHead(404).end();
        }
        // Byte ranges let the browser seek through the recordings.
        const headers = {
            "accept-ranges": "bytes",
            "content-type": types[path.extname(file)] || "application/octet-stream"
        };
        const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || "");
        let slice;
        if (range) {
            const start = Number(range[1]),
                end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
            if (start > end) return response.writeHead(416, { "content-range": `bytes */${size}` }).end();
            slice = { start, end };
            headers["content-range"] = `bytes ${start}-${end}/${size}`;
            headers["content-length"] = end - start + 1;
        } else headers["content-length"] = size;
        response.writeHead(range ? 206 : 200, headers);
        if (request.method === "HEAD") return response.end();
        const stream = fs.createReadStream(file, slice);
        stream.on("error", () => response.destroy());
        response.on("close", () => stream.destroy());
        stream.pipe(response);
    });
}

if (require.main === module) {
    const port = Number(process.argv[2] || 8086);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid site port");
    const server = createSiteServer();
    server.listen(port, "127.0.0.1", () =>
        console.log(`EmberProbe website: http://127.0.0.1:${server.address().port}${base}`)
    );
}
module.exports = { createSiteServer, base };
