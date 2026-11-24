// Minimal S3-compatible local HTTP server for testing `workerd --experimental` cluster mode.
// Supports conditional CAS PUT (If-None-Match / If-Match), GET, HEAD, DELETE, ListObjectsV2, and batch DeleteObjects.

import http from "node:http";
import crypto from "node:crypto";

export function startMockS3(port = 0) {
  const buckets = new Map();
  const requestLog = [];
  const dropRules = [];
  let droppedSockets = 0;

  function getBucket(name) {
    let b = buckets.get(name);
    if (!b) {
      b = new Map();
      buckets.set(name, b);
    }
    return b;
  }

  function xmlEscape(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function normEtag(v) {
    return String(v ?? "").trim().replace(/^"|"$/g, "");
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    const dropIdx = dropRules.findIndex((rule) => rule.remaining > 0 && rule.match(req.method, url.pathname));
    if (dropIdx !== -1) {
      dropRules[dropIdx].remaining--;
      droppedSockets++;
      requestLog.push({
        ts: Date.now(),
        method: req.method,
        path: url.pathname,
        status: 0,
        dropped: true,
        auth: typeof req.headers.authorization === "string" ? req.headers.authorization : "",
        sessionToken:
          typeof req.headers["x-amz-security-token"] === "string"
            ? req.headers["x-amz-security-token"]
            : "",
      });
      req.socket.destroy();
      return;
    }

    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const parts = url.pathname.replace(/^\/+/, "").split("/");
      const bucketName = decodeURIComponent(parts[0] || "");
      const key = parts.slice(1).map(decodeURIComponent).join("/");

      const finish = (status, headers, payload) => {
        requestLog.push({
          ts: Date.now(),
          method: req.method,
          path: url.pathname,
          status,
          auth: typeof req.headers.authorization === "string" ? req.headers.authorization : "",
          sessionToken:
            typeof req.headers["x-amz-security-token"] === "string"
              ? req.headers["x-amz-security-token"]
              : "",
        });
        res.writeHead(status, headers);
        res.end(payload);
      };

      if (!bucketName) {
        return finish(200, { "content-type": "application/xml" }, "<ListAllMyBucketsResult/>");
      }

      const bucket = getBucket(bucketName);

      // Batch delete: POST /<bucket>?delete
      if (req.method === "POST" && !key && url.searchParams.has("delete")) {
        const xml = body.toString("utf8");
        const keyMatches = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)];
        const deleted = [];
        for (const m of keyMatches) {
          const k = m[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
          bucket.delete(k);
          deleted.push(`<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`);
        }
        return finish(
          200,
          { "content-type": "application/xml" },
          `<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${deleted.join("")}</DeleteResult>`,
        );
      }

      // ListObjectsV2: GET /<bucket>
      if (req.method === "GET" && !key) {
        const prefix = url.searchParams.get("prefix") ?? "";
        const delimiter = url.searchParams.get("delimiter") ?? "";
        const startAfter = url.searchParams.get("start-after") ?? "";
        const continuation = url.searchParams.get("continuation-token") ?? "";
        const maxKeys = Number(url.searchParams.get("max-keys") ?? "1000");

        let keys = [...bucket.keys()].filter((k) => k.startsWith(prefix)).sort();
        const cursor = continuation || startAfter;
        if (cursor) keys = keys.filter((k) => k > cursor);

        const contents = [];
        const commonPrefixes = new Set();
        for (const k of keys) {
          if (delimiter) {
            const rest = k.slice(prefix.length);
            const idx = rest.indexOf(delimiter);
            if (idx !== -1) {
              commonPrefixes.add(prefix + rest.slice(0, idx + delimiter.length));
              continue;
            }
          }
          contents.push(k);
        }

        const sliced = contents.slice(0, maxKeys);
        const isTruncated = contents.length > maxKeys;
        const nextToken = isTruncated ? sliced[sliced.length - 1] : "";

        const contentsXml = sliced
          .map((k) => {
            const obj = bucket.get(k);
            return `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${obj.lastModified.toISOString()}</LastModified><ETag>&quot;${obj.etag}&quot;</ETag><Size>${obj.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
          })
          .join("");
        const prefixesXml = [...commonPrefixes]
          .sort()
          .map((p) => `<CommonPrefixes><Prefix>${xmlEscape(p)}</Prefix></CommonPrefixes>`)
          .join("");

        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
          `<Name>${xmlEscape(bucketName)}</Name>` +
          `<Prefix>${xmlEscape(prefix)}</Prefix>` +
          `<KeyCount>${sliced.length + commonPrefixes.size}</KeyCount>` +
          `<MaxKeys>${maxKeys}</MaxKeys>` +
          `<IsTruncated>${isTruncated}</IsTruncated>` +
          (nextToken ? `<NextContinuationToken>${xmlEscape(nextToken)}</NextContinuationToken>` : "") +
          contentsXml +
          prefixesXml +
          `</ListBucketResult>`;
        return finish(200, { "content-type": "application/xml" }, xml);
      }

      if ((req.method === "PUT" || req.method === "HEAD") && !key) {
        return finish(200, {}, "");
      }

      // PUT /<bucket>/<key> with conditional CAS
      if (req.method === "PUT" && key) {
        const existing = bucket.get(key);
        const ifNoneMatch = req.headers["if-none-match"];
        const ifMatch = req.headers["if-match"];
        if (ifNoneMatch === "*" && existing) {
          return finish(
            412,
            { "content-type": "application/xml" },
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>Object already exists</Message></Error>`,
          );
        }
        if (ifMatch !== undefined && (!existing || normEtag(ifMatch) !== existing.etag)) {
          return finish(
            412,
            { "content-type": "application/xml" },
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>ETag mismatch</Message></Error>`,
          );
        }
        const etag = crypto.createHash("md5").update(body).digest("hex");
        bucket.set(key, {
          body,
          etag,
          lastModified: new Date(),
          contentType: req.headers["content-type"] || "application/octet-stream",
        });
        return finish(200, { ETag: `"${etag}"` }, "");
      }

      // GET /<bucket>/<key>
      if (req.method === "GET" && key) {
        const obj = bucket.get(key);
        if (!obj) {
          return finish(
            404,
            { "content-type": "application/xml" },
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>Not found</Message><Key>${xmlEscape(key)}</Key></Error>`,
          );
        }
        const ifNoneMatch = req.headers["if-none-match"];
        if (ifNoneMatch && normEtag(ifNoneMatch) === obj.etag) {
          return finish(304, { ETag: `"${obj.etag}"` }, "");
        }
        return finish(
          200,
          {
            "content-type": obj.contentType,
            "content-length": String(obj.body.length),
            ETag: `"${obj.etag}"`,
            "Last-Modified": obj.lastModified.toUTCString(),
          },
          obj.body,
        );
      }

      // HEAD /<bucket>/<key>
      if (req.method === "HEAD" && key) {
        const obj = bucket.get(key);
        if (!obj) return finish(404, {}, "");
        return finish(
          200,
          {
            "content-type": obj.contentType,
            "content-length": String(obj.body.length),
            ETag: `"${obj.etag}"`,
            "Last-Modified": obj.lastModified.toUTCString(),
          },
          "",
        );
      }

      // DELETE /<bucket>/<key>
      if (req.method === "DELETE" && key) {
        const existing = bucket.get(key);
        const ifMatch = req.headers["if-match"];
        if (ifMatch !== undefined && (!existing || normEtag(ifMatch) !== existing.etag)) {
          return finish(
            412,
            { "content-type": "application/xml" },
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>ETag mismatch</Message></Error>`,
          );
        }
        bucket.delete(key);
        return finish(204, {}, "");
      }

      return finish(405, {}, "Method Not Allowed");
    });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        port: actualPort,
        url: `http://127.0.0.1:${actualPort}`,
        buckets,
        requestLog,
        dropNext(match, count = 1) {
          dropRules.push({ match, remaining: count });
        },
        get droppedSockets() {
          return droppedSockets;
        },
        listKeys(bucketName = "camel-cluster") {
          const b = buckets.get(bucketName);
          if (!b) return [];
          return [...b.entries()].map(([k, v]) => ({ key: k, bytes: v.body.length, etag: v.etag }));
        },
        close() {
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}
