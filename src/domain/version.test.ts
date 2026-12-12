import test from "node:test";
import assert from "node:assert/strict";

import { compareVersions } from "./version.ts";

test("比较版本号：按数字而不是字符串", () => {
  assert.ok(compareVersions("v0.3.0", "0.2.0") > 0);
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.ok(compareVersions("2.0", "1.99.99") > 0);
});

test("比较版本号：前缀、段数不同与后缀", () => {
  assert.equal(compareVersions("v1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("1.2", "1.2.0"), 0);
  assert.equal(compareVersions("v1.0.0-beta", "1.0.0"), 0);
  assert.equal(compareVersions("1.0.0+build.5", "1.0.0"), 0);
});

test("比较版本号：无效段按 0 处理", () => {
  assert.equal(compareVersions("", ""), 0);
  assert.equal(compareVersions("x.y.z", "0.0.0"), 0);
  assert.ok(compareVersions("1.0.0", "0.999.999") > 0);
});
