import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { createSafeFetch, isBlockedAddress, SsrfError } from "../safe-fetch.js";

// The test server listens on 127.0.0.1. To simulate "a public site" we give the
// fetcher a fake resolver (public.test -> 127.0.0.1) and a policy that treats
// 127.0.0.1 alone as public; every other blocked address stays blocked.
const PUBLIC_STAND_IN = "127.0.0.1";
const testPolicy = (ip) => ip !== PUBLIC_STAND_IN && isBlockedAddress(ip);

function fakeResolver(table) {
  return (hostname, options, callback) => {
    const entry = table[hostname];
    if (!entry) {
      const err = new Error(`ENOTFOUND ${hostname}`);
      err.code = "ENOTFOUND";
      return callback(err);
    }
    const addresses = (Array.isArray(entry) ? entry : [entry]).map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));
    callback(null, addresses);
  };
}

describe("isBlockedAddress", () => {
  const blocked = [
    "127.0.0.1", "127.1.2.3", "10.0.0.1", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "0.1.2.3",
    "224.0.0.1", "255.255.255.255", "::1", "[::1]", "::", "fe80::1", "fc00::1",
    "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe",
  ];
  const allowed = ["8.8.8.8", "93.184.215.14", "172.15.0.1", "172.32.0.1", "2606:4700:4700::1111"];

  for (const ip of blocked) {
    it(`blocks ${ip}`, () => assert.strictEqual(isBlockedAddress(ip), true));
  }
  for (const ip of allowed) {
    it(`allows ${ip}`, () => assert.strictEqual(isBlockedAddress(ip), false));
  }
});

describe("createSafeFetch", () => {
  let server;
  let port;

  before(async () => {
    server = createServer((req, res) => {
      const u = new URL(req.url, "http://x");
      const to = u.searchParams.get("to");
      switch (u.pathname) {
        case "/redirect":
          res.writeHead(Number(u.searchParams.get("status") || 302), { Location: to });
          return res.end();
        case "/loop":
          res.writeHead(302, { Location: "/loop" });
          return res.end();
        case "/gzip":
          res.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip" });
          return res.end(gzipSync("<h1>compressed</h1>"));
        case "/secret":
          res.writeHead(200, { "Content-Type": "text/html" });
          return res.end("<p>internal secret</p>");
        case "/missing":
          res.writeHead(404);
          return res.end("nope");
        default:
          res.writeHead(200, { "Content-Type": "text/html" });
          return res.end("<h1>public page</h1>");
      }
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });

  after(() => server.close());

  function makeFetch(extraHosts = {}) {
    return createSafeFetch({
      isBlocked: testPolicy,
      resolve: fakeResolver({ "public.test": PUBLIC_STAND_IN, ...extraHosts }),
      userAgent: "test",
    });
  }

  it("fetches an allowed URL", async () => {
    const res = await makeFetch()(`http://public.test:${port}/`);
    assert.strictEqual(res.ok, true);
    assert.match(res.body, /public page/);
  });

  it("follows a relative redirect to an allowed host", async () => {
    const res = await makeFetch()(`http://public.test:${port}/redirect?to=/page`);
    assert.strictEqual(res.ok, true);
    assert.match(res.body, /public page/);
    assert.strictEqual(res.url, `http://public.test:${port}/page`);
  });

  for (const target of [
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/admin",
    "http://192.168.1.1/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.2]/",
    "http://127.0.0.2/",
  ]) {
    it(`blocks a redirect to ${target}`, async () => {
      await assert.rejects(
        makeFetch()(`http://public.test:${port}/redirect?to=${encodeURIComponent(target)}`),
        SsrfError
      );
    });
  }

  it("blocks a redirect to a host name that resolves to a private address", async () => {
    await assert.rejects(
      makeFetch({ "internal.test": "10.1.2.3" })(
        `http://public.test:${port}/redirect?to=${encodeURIComponent("http://internal.test/secret")}`
      ),
      SsrfError
    );
  });

  for (const status of [301, 303, 307, 308]) {
    it(`re-validates ${status} redirects`, async () => {
      await assert.rejects(
        makeFetch()(
          `http://public.test:${port}/redirect?status=${status}&to=${encodeURIComponent("http://169.254.169.254/")}`
        ),
        SsrfError
      );
    });
  }

  it("blocks a redirect to a non-http scheme", async () => {
    await assert.rejects(
      makeFetch()(`http://public.test:${port}/redirect?to=${encodeURIComponent("file:///etc/passwd")}`),
      /scheme 'file' is not allowed/
    );
  });

  it("stops after too many redirects", async () => {
    await assert.rejects(makeFetch()(`http://public.test:${port}/loop`), /Too many redirects/);
  });

  it("rejects a host if any of its addresses is private", async () => {
    await assert.rejects(
      makeFetch({ "mixed.test": ["93.184.215.14", "127.0.0.2"] })(`http://mixed.test:${port}/`),
      SsrfError
    );
  });

  it("resolves each host once and connects to the checked address (no rebinding)", async () => {
    let calls = 0;
    const rebinding = (hostname, options, callback) => {
      calls++;
      // First answer passes the check; any second lookup would point at metadata.
      const address = calls === 1 ? PUBLIC_STAND_IN : "169.254.169.254";
      callback(null, [{ address, family: 4 }]);
    };
    const res = await createSafeFetch({ isBlocked: testPolicy, resolve: rebinding })(
      `http://rebind.test:${port}/`
    );
    assert.strictEqual(calls, 1);
    assert.match(res.body, /public page/);
  });

  it("decompresses gzip bodies", async () => {
    const res = await makeFetch()(`http://public.test:${port}/gzip`);
    assert.match(res.body, /compressed/);
  });

  it("returns non-2xx responses with ok=false", async () => {
    const res = await makeFetch()(`http://public.test:${port}/missing`);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.status, 404);
  });

  it("with allowLocal, reaches local addresses but still checks schemes and hop limit", async () => {
    const f = createSafeFetch({ allowLocal: true });
    const res = await f(`http://127.0.0.1:${port}/redirect?to=/secret`);
    assert.match(res.body, /internal secret/);
    await assert.rejects(
      f(`http://127.0.0.1:${port}/redirect?to=${encodeURIComponent("file:///etc/passwd")}`),
      /not allowed/
    );
    await assert.rejects(f(`http://127.0.0.1:${port}/loop`), /Too many redirects/);
  });
});
