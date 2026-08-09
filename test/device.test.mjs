/**
 * Device fingerprint spoofing.
 *
 * The upstream stamps X-Visitor-Id on every request via its own "sentinel"
 * fetch plugin. Two properties matter and are tested here:
 *   · the id is computed exactly as the site computes it, and
 *   · each device is internally consistent, because an impossible device
 *     (macOS platform, Windows UA) is a louder signal than no device at all.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { makeDevice } from "../src/pool/device.mjs";
import { ContextClient } from "../src/pool/contextai.mjs";

describe("设备指纹", () => {
  test("visitorId 与站点算法一致：sha256(JSON).slice(0,20) 小写十六进制", () => {
    for (let i = 0; i < 50; i++) {
      const d = makeDevice();
      assert.match(d.visitorId, /^[0-9a-f]{20}$/, `格式不符: ${d.visitorId}`);
      // Recompute from the exposed components — catches any drift between the
      // published id and the fields it claims to summarise.
      const expect = createHash("sha256")
        .update(JSON.stringify(d.components)).digest("hex").slice(0, 20);
      assert.equal(d.visitorId, expect, "visitorId 与其成分不符");
    }
  });

  test("字段顺序必须与站点 ipe() 一致——JSON.stringify 对顺序敏感", () => {
    // Reordering changes the digest, so a real browser on the same device
    // would produce a different id than we do. Pin the order.
    assert.deepEqual(Object.keys(makeDevice().components), [
      "screenResolution", "colorDepth", "pixelRatio", "platform",
      "hardwareConcurrency", "deviceMemory", "timezone", "canvas",
      "webgl", "fonts", "maxTouchPoints",
    ]);
  });

  test("设备内部自洽：平台、UA、Sec-CH-UA-Platform、GPU 不得互相矛盾", () => {
    for (let i = 0; i < 200; i++) {
      const d = makeDevice();
      const p = d.components.platform;
      if (p === "MacIntel") {
        assert.match(d.userAgent, /Macintosh/, "MacIntel 却报 Windows UA");
        assert.equal(d.secChUaPlatform, '"macOS"');
        assert.match(d.components.webgl, /Apple/, "MacIntel 却配非 Apple GPU");
        assert.doesNotMatch(d.userAgent, /Windows/);
      } else {
        assert.equal(p, "Win32");
        assert.match(d.userAgent, /Windows NT/, "Win32 却报 Mac UA");
        assert.equal(d.secChUaPlatform, '"Windows"');
        assert.doesNotMatch(d.components.webgl, /Apple M/, "Win32 却配 Apple 芯片");
      }
      // UA version and Sec-CH-UA version must be the same number.
      const uaV = d.userAgent.match(/Chrome\/(\d+)/)[1];
      assert.ok(d.secChUa.includes(`"Google Chrome";v="${uaV}"`),
        `UA 报 Chrome ${uaV}，Sec-CH-UA 却是 ${d.secChUa}`);
    }
  });

  test("每个设备唯一——共用指纹会让整批账号被一并识别", () => {
    const ids = new Set();
    for (let i = 0; i < 2000; i++) ids.add(makeDevice().visitorId);
    assert.equal(ids.size, 2000);
  });

  test("客户端把指纹写进请求头，且与 UA 同源", () => {
    const c = new ContextClient({ baseUrl: "https://example.com" });
    assert.match(c.headers["X-Visitor-Id"], /^[0-9a-f]{20}$/);
    assert.equal(c.headers["X-Visitor-Id"], c.device.visitorId);
    assert.equal(c.headers["User-Agent"], c.device.userAgent);
    assert.equal(c.headers["Sec-CH-UA"], c.device.secChUa);
    assert.equal(c.headers["Sec-CH-UA-Platform"], c.device.secChUaPlatform);
  });

  test("两个客户端拿到不同设备", () => {
    const a = new ContextClient({ baseUrl: "https://e.com" });
    const b = new ContextClient({ baseUrl: "https://e.com" });
    assert.notEqual(a.device.visitorId, b.device.visitorId);
  });

  test("可注入设备——重新登录应沿用注册时的那台机器", () => {
    // An account whose fingerprint changes every session is itself anomalous.
    const d = makeDevice();
    const c = new ContextClient({ baseUrl: "https://e.com", device: d });
    assert.equal(c.headers["X-Visitor-Id"], d.visitorId);
    assert.equal(c.headers["User-Agent"], d.userAgent);
  });
});

describe("设备持久化", () => {
  test("同一账号跨会话沿用同一台设备", async () => {
    // Accounts must differ from each other but stay stable across their own
    // sessions: an account that appears to hop machines on every login is as
    // anomalous as a batch that all share one machine.
    const { Store } = await import("../src/pool/store.mjs");
    const { makeDevice, serializeDevice, restoreDevice } = await import("../src/pool/device.mjs");
    const s = new Store(":memory:");
    const a = s.createAccount({ email: "x@y.com", password: "p" });
    const d = makeDevice();
    s.updateAccount({ ...a, device: serializeDevice(d), status: a.status });

    const back = restoreDevice(s.getAccount(a.id).device);
    assert.equal(back.visitorId, d.visitorId);
    assert.equal(back.userAgent, d.userAgent);
    assert.equal(back.secChUa, d.secChUa);
    assert.deepEqual(back.components, d.components);
  });

  test("device 为空 / 损坏时安全回退到新设备", async () => {
    const { restoreDevice } = await import("../src/pool/device.mjs");
    for (const bad of ["", null, undefined, "{bad json", '{"visitorId":"only-this"}', "[]"]) {
      const d = restoreDevice(bad);
      assert.match(d.visitorId, /^[0-9a-f]{20}$/, `未能回退: ${bad}`);
      assert.ok(d.userAgent && d.secChUa && d.secChUaPlatform);
    }
  });

  test("旧库升级后 accounts 表带上 device 列", async () => {
    const { Store } = await import("../src/pool/store.mjs");
    const s = new Store(":memory:");
    const cols = new Set(s.db.prepare("PRAGMA table_info(accounts)").all().map((c) => c.name));
    assert.ok(cols.has("device"), "缺少 device 列");
  });
});
