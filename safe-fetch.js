// SSRF-safe HTTP(S) fetching (CWE-918).
//
// Every request hop is checked, not just the URL the caller passed in:
// - only http: and https: are allowed, on the first URL and on every redirect;
// - redirects are followed manually (at most MAX_REDIRECTS hops), each one re-validated;
// - a host name is resolved once per connection, ALL returned addresses are checked,
//   and the socket connects only to those checked addresses (no second DNS lookup,
//   so DNS rebinding between "check" and "connect" is not possible).

import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { lookup as dnsLookup } from "node:dns";

export const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export const BLOCKED_MESSAGE =
  "URLs pointing to private or internal network addresses are not allowed. Use --allow-local flag to permit local network access.";

export class SsrfError extends Error {
  constructor(message = BLOCKED_MESSAGE) {
    super(message);
    this.name = "SsrfError";
  }
}

// Addresses that must never be fetched: loopback, private, link-local (cloud metadata),
// carrier-grade NAT, unspecified, multicast, reserved, and IPv6 forms that embed IPv4.
// Two lists: net.BlockList matches IPv4 addresses against IPv4-mapped IPv6 rules, so a
// single list holding ::ffff:0:0/96 would block every IPv4 address.
const blockListV4 = new net.BlockList();
const blockListV6 = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this network", includes 0.0.0.0
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // carrier-grade NAT (RFC 6598)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata (169.254.169.254)
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes 255.255.255.255
]) {
  blockListV4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 96], // unspecified, loopback (::1), IPv4-compatible (deprecated)
  ["::ffff:0:0", 96], // IPv4-mapped (::ffff:127.0.0.1), all blocked: never needed for real sites
  ["64:ff9b::", 96], // NAT64 well-known prefix
  ["64:ff9b:1::", 48], // NAT64 local-use
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
]) {
  blockListV6.addSubnet(network, prefix, "ipv6");
}

/** True if `address` (an IP literal, IPv6 optionally in brackets) must not be fetched. */
export function isBlockedAddress(address) {
  const ip = String(address).replace(/^\[|\]$/g, "");
  const family = net.isIP(ip);
  if (family === 4) return blockListV4.check(ip, "ipv4");
  if (family === 6) return blockListV6.check(ip, "ipv6");
  return false; // not an IP literal
}

/**
 * Create a fetch function that returns `{ status, statusText, ok, url, redirected, body }`.
 *
 * Options (mainly for tests):
 * - allowLocal: skip the address checks (scheme checks and the hop limit still apply).
 * - isBlocked:  predicate on an IP address string; defaults to isBlockedAddress.
 * - resolve:    dns.lookup-compatible function; called with { all: true }.
 */
export function createSafeFetch({
  allowLocal = false,
  isBlocked = isBlockedAddress,
  resolve = dnsLookup,
  userAgent,
  maxRedirects = MAX_REDIRECTS,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  // Passed to http(s).request as `lookup`: resolves once, validates every address,
  // and hands only the validated addresses to the socket.
  function checkedLookup(hostname, options, callback) {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err || !addresses || addresses.length === 0) {
        return callback(new Error(`Could not resolve hostname: ${hostname}`));
      }
      if (!allowLocal && addresses.some((a) => isBlocked(a.address))) {
        return callback(new SsrfError());
      }
      if (options && options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  }

  function validateUrl(urlString) {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      throw new Error("Invalid URL format");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `URL scheme '${parsed.protocol.slice(0, -1)}' is not allowed. Only http and https are supported.`
      );
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!allowLocal && net.isIP(host) && isBlocked(host)) {
      throw new SsrfError();
    }
    return parsed;
  }

  function requestOnce(parsed) {
    const client = parsed.protocol === "https:" ? https : http;
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    return new Promise((resolvePromise, reject) => {
      const req = client.request(
        {
          protocol: parsed.protocol,
          hostname: host,
          port: parsed.port || undefined,
          path: parsed.pathname + parsed.search,
          method: "GET",
          headers: {
            ...(userAgent ? { "User-Agent": userAgent } : {}),
            Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
            "Accept-Encoding": "gzip, deflate, br",
          },
          // IP literals do not go through `lookup`; they were checked in validateUrl.
          lookup: checkedLookup,
          agent: false,
          timeout: timeoutMs,
        },
        (res) => resolvePromise(res)
      );
      req.on("timeout", () => req.destroy(new Error(`Request timed out after ${timeoutMs} ms`)));
      req.on("error", reject);
      req.end();
    });
  }

  function readBody(res) {
    let stream = res;
    const encoding = String(res.headers["content-encoding"] || "").trim().toLowerCase();
    if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(zlib.createGunzip());
    else if (encoding === "deflate") stream = res.pipe(zlib.createInflate());
    else if (encoding === "br") stream = res.pipe(zlib.createBrotliDecompress());
    return new Promise((resolvePromise, reject) => {
      const chunks = [];
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf-8")));
      stream.on("error", reject);
      if (stream !== res) res.on("error", reject);
    });
  }

  return async function safeFetch(urlString) {
    let current = validateUrl(urlString);
    for (let hop = 0; ; hop++) {
      const res = await requestOnce(current);
      const location = res.headers.location;
      if (REDIRECT_STATUSES.has(res.statusCode) && location) {
        res.resume(); // discard redirect body
        if (hop >= maxRedirects) {
          throw new Error(`Too many redirects (more than ${maxRedirects})`);
        }
        let next;
        try {
          next = new URL(location, current).href;
        } catch {
          throw new Error("Invalid redirect location");
        }
        current = validateUrl(next);
        continue;
      }
      const body = await readBody(res);
      return {
        status: res.statusCode,
        statusText: res.statusMessage || "",
        ok: res.statusCode >= 200 && res.statusCode < 300,
        url: current.href,
        redirected: hop > 0,
        body,
      };
    }
  };
}
