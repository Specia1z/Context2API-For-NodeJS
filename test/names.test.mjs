/**
 * Mailbox local-part generation.
 *
 * The hard requirement is uniqueness — a duplicate wastes a whole registration
 * (mailbox, captcha solve, proxy egress) before failing at the DB's UNIQUE
 * constraint. Plausibility is the secondary goal.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { humanLocalPart } from "../src/pool/names.mjs";
import { Store } from "../src/pool/store.mjs";

describe("邮箱前缀生成", () => {
  test("形如真人邮箱：含姓名，且只用合法字符", () => {
    for (let i = 0; i < 200; i++) {
      const lp = humanLocalPart();
      assert.match(lp, /^[a-z0-9][a-z0-9._-]*[a-z0-9]$/, `非法字符或首尾分隔符: ${lp}`);
      assert.ok(lp.length >= 4 && lp.length <= 24, `长度异常: ${lp}`);
      // Must contain a run of letters — a name, not just digits.
      assert.match(lp, /[a-z]{3,}/, `看不出姓名: ${lp}`);
    }
  });

  test("包含生日数字", () => {
    let withDigits = 0;
    for (let i = 0; i < 100; i++) if (/\d/.test(humanLocalPart())) withDigits++;
    assert.equal(withDigits, 100, "每个前缀都应带生日数字");
  });

  test("taken 谓词能阻止重复", () => {
    const taken = new Set();
    for (let i = 0; i < 1000; i++) {
      const lp = humanLocalPart({ taken: (x) => taken.has(x) });
      assert.ok(!taken.has(lp), `返回了已占用的前缀: ${lp}`);
      taken.add(lp);
    }
    assert.equal(taken.size, 1000);
  });

  test("配合数据库去重，5000 个地址零冲突", () => {
    // Without dedup this collides ~10 times per 5000 (birthday paradox), so
    // this test would fail against a generator that ignored `taken`.
    const s = new Store(":memory:");
    for (let i = 0; i < 5000; i++) {
      const lp = humanLocalPart({ taken: (x) => s.localPartTaken(x) });
      s.createAccount({ email: `${lp}@d.com`, password: "p" });
    }
    assert.equal(s.stats().total, 5000);
  });

  test("不去重时确实会碰撞——证明去重不是摆设", () => {
    const seen = new Set();
    let collisions = 0;
    for (let i = 0; i < 5000; i++) {
      const lp = humanLocalPart();
      if (seen.has(lp)) collisions++;
      seen.add(lp);
    }
    assert.ok(collisions > 0, "若此断言失败，说明空间已足够大，去重测试失去意义");
  });

  test("maxLen 生效——provider 截断不得破坏唯一性", () => {
    // temporam hard-truncates to 8. Generating at full length and letting the
    // provider cut it produced 69 collisions per 500: the uniqueness check ran
    // on a string the provider then discarded half of.
    const seen = new Set();
    let collisions = 0;
    for (let i = 0; i < 500; i++) {
      const lp = humanLocalPart({ taken: (x) => seen.has(x), maxLen: 8 });
      assert.ok(lp.length <= 8, `超出 maxLen: ${lp}`);
      if (seen.has(lp)) collisions++;
      seen.add(lp);
    }
    assert.equal(collisions, 0);
  });

  test("候选耗尽时退化为数字后缀，而不是返回重复值", () => {
    // tries=1 with a tiny length budget forces the fallback path.
    const taken = new Set();
    for (let i = 0; i < 300; i++) {
      const lp = humanLocalPart({ taken: (x) => taken.has(x), tries: 1, maxLen: 6 });
      assert.ok(!taken.has(lp), `后备路径返回了重复值: ${lp}`);
      taken.add(lp);
    }
    assert.equal(taken.size, 300);
  });

  test("localPartTaken 同时匹配裸前缀与带域名地址", () => {
    const s = new Store(":memory:");
    s.createAccount({ email: "john.smith0714@example.com", password: "p" });
    assert.equal(s.localPartTaken("john.smith0714"), true);
    assert.equal(s.localPartTaken("jane.smith0714"), false);
  });
});

describe("显示名与邮箱一致性", () => {
  test("显示名必须与邮箱前缀同源", async () => {
    // `kimberlyroberts0920` with a display name of `user_63dbcd` is a
    // contradiction no real signup produces — and it was the most mechanical
    // string we sent, undoing what the human-looking address achieved.
    const { humanIdentity } = await import("../src/pool/names.mjs");
    for (let i = 0; i < 200; i++) {
      const id = humanIdentity();
      const lp = id.localPart.toLowerCase();
      const f = id.first.toLowerCase();
      const l = id.last.toLowerCase();
      // The address uses either the full name or its initial, depending on style.
      assert.ok(lp.includes(f) || lp.startsWith(f[0]), `名不同源: ${lp} / ${f}`);
      assert.ok(lp.includes(l) || lp.includes(l[0]), `姓不同源: ${lp} / ${l}`);
      assert.ok(id.fullName.length > 0);
      assert.doesNotMatch(id.fullName, /user_|^[0-9a-f]{6}$/, "显示名不得是机械格式");
    }
  });

  test("显示名形态多样——统一的 First Last 本身就是特征", async () => {
    const { humanIdentity } = await import("../src/pool/names.mjs");
    const shapes = new Set();
    for (let i = 0; i < 300; i++) {
      const n = humanIdentity().fullName;
      if (/^[a-z]+$/.test(n)) shapes.add("lower");
      else if (/^[A-Z][a-z]+$/.test(n)) shapes.add("firstOnly");
      else if (/[A-Z]\.$/.test(n)) shapes.add("firstInitial");
      else shapes.add("full");
    }
    assert.ok(shapes.size >= 3, `形态过于单一: ${[...shapes].join(",")}`);
  });

  test("humanLocalPart 仍可用（向后兼容）", async () => {
    const { humanLocalPart } = await import("../src/pool/names.mjs");
    assert.match(humanLocalPart(), /^[a-z0-9][a-z0-9._-]*$/);
  });
});
