/**
 * Real browser-computed fingerprints.
 *
 * These run an actual Chrome, so they are slower than the rest of the suite and
 * skip cleanly when no browser is present (CI, containers).
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { findBrowser } from "../src/pool/captcha-browser.mjs";
import { computeRealFingerprint } from "../src/pool/fingerprint.mjs";

const HAS_BROWSER = Boolean(findBrowser(""));

describe("真实设备指纹", { skip: HAS_BROWSER ? false : "本机无浏览器" }, () => {
  test("canvas 各设备唯一——站点只哈希 PNG 末 64 字符", async () => {
    // Noise near the top of the image can be absorbed by deflate block
    // boundaries and leave that tail unchanged: measured 3 distinct values out
    // of 5 before the offsets were moved into the final rows. An identical
    // canvas across accounts is a perfect batch marker, so this is the single
    // most important trait to keep unique.
    const seen = new Set();
    for (let i = 0; i < 4; i++) {
      const f = await computeRealFingerprint({ headless: true, timeoutMs: 60_000 });
      assert.ok(f, "指纹生成失败");
      assert.equal(f.components.canvas.length, 64, "canvas 应为末 64 字符");
      seen.add(f.components.canvas);
    }
    assert.equal(seen.size, 4, "canvas 在各设备间必须不同");
  });

  test("环境伪装生效：不得暴露无头默认值", async () => {
    const f = await computeRealFingerprint({ headless: true, timeoutMs: 60_000 });
    const c = f.components;
    // Raw headless values measured on this host: [800,600] screen, "Microsoft
    // Basic Render Driver" (software rendering), maxTouchPoints 10. All three
    // would be identical for every account and unmistakably automated.
    assert.notDeepEqual(c.screenResolution, [800, 600], "暴露无头默认分辨率");
    assert.doesNotMatch(String(c.webgl), /Basic Render Driver/, "暴露软件渲染");
    assert.equal(c.maxTouchPoints, 0, "桌面浏览器应为 0");
    // Timezone must agree with the en-US Accept-Language we send.
    assert.match(c.timezone, /^America\//, `时区与语言不自洽: ${c.timezone}`);
  });

  test("visitorId 由站点算法算出：20 位小写十六进制", async () => {
    const f = await computeRealFingerprint({ headless: true, timeoutMs: 60_000 });
    assert.match(f.visitorId, /^[0-9a-f]{20}$/);
    // UA / Sec-CH-UA / platform must all agree, as in device.mjs.
    if (f.components.platform === "MacIntel") {
      assert.match(f.userAgent, /Macintosh/);
      assert.equal(f.secChUaPlatform, '"macOS"');
    } else {
      assert.match(f.userAgent, /Windows NT/);
      assert.equal(f.secChUaPlatform, '"Windows"');
    }
    const uaV = f.userAgent.match(/Chrome\/(\d+)/)[1];
    assert.ok(f.secChUa.includes(`"Google Chrome";v="${uaV}"`), "UA 与 Sec-CH-UA 版本不一致");
  });
});
