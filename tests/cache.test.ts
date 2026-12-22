import { expect, test } from "bun:test";
import {
  cached,
  cacheGet,
  cacheInvalidatePrefix,
  cacheSet,
  tokenKey,
  tokenPrefix,
} from "@/services/cache";

test("cached() computes once, and again after expiry", async () => {
  let calls = 0;
  const read = (key: string, ttl: number) => cached(key, ttl, async () => ++calls);
  expect([await read("long", 10_000), await read("long", 10_000)]).toEqual([1, 1]);
  await read("short", 1);
  await new Promise((r) => setTimeout(r, 5));
  expect(await read("short", 1)).toBe(3);
});

test("invalidating a token removes only that token's entries", () => {
  for (const token of ["one", "two"]) {
    cacheSet(tokenKey(token, "me"), token, 10_000);
    cacheSet(tokenKey(token, "adaccounts"), token, 10_000);
  }
  expect(cacheInvalidatePrefix(tokenPrefix("one"))).toBe(2);
  expect(cacheGet(tokenKey("one", "me"))).toBeUndefined();
  expect(cacheGet<string>(tokenKey("two", "me"))).toBe("two");
});

test("keys never contain the raw token", () => {
  expect(tokenKey("my-secret-token-aaaa", "me")).not.toContain("secret");
});
