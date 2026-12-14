/**
 * Environment guard (MASTER §14 dev/staging/prod definition):
 * unknown HELIX_ENVIRONMENT refuses boot by name; prod refuses the
 * dev-only HELIX_INSECURE_COOKIES=1; a valid boot names its environment
 * in the startup log; unset defaults to dev (unchanged local behaviour).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startApi } from "./helpers/apiHarness.mjs";

const require = createRequire(import.meta.url);
const { resolveEnvironment, assertEnvironmentBoot, EnvironmentError } =
  require("../dist/services/environment.js");

test("unit: environment names — unset/empty is dev, case/space tolerant, unknown refused by name", () => {
  assert.equal(resolveEnvironment(undefined), "dev");
  assert.equal(resolveEnvironment(""), "dev");
  assert.equal(resolveEnvironment("  DEV "), "dev");
  assert.equal(resolveEnvironment("Staging"), "staging");
  assert.equal(resolveEnvironment("prod"), "prod");
  assert.throws(() => resolveEnvironment("production"), (e) => {
    assert.ok(e instanceof EnvironmentError);
    assert.equal(e.code, "unknown_environment");
    assert.match(e.message, /dev, staging, prod/);
    return true;
  });
  assert.throws(() => resolveEnvironment("prd"), /unknown_environment/);
});

test("unit: prod + insecure cookies refused by name; dev/staging unaffected", () => {
  assert.equal(assertEnvironmentBoot({ HELIX_ENVIRONMENT: "dev", HELIX_INSECURE_COOKIES: "1" }), "dev");
  assert.equal(assertEnvironmentBoot({ HELIX_ENVIRONMENT: "staging", HELIX_INSECURE_COOKIES: "1" }), "staging");
  assert.equal(assertEnvironmentBoot({ HELIX_ENVIRONMENT: "prod" }), "prod");
  assert.throws(
    () => assertEnvironmentBoot({ HELIX_ENVIRONMENT: "prod", HELIX_INSECURE_COOKIES: "1" }),
    (e) => e.code === "insecure_cookies_in_prod",
  );
});

test("boot: unknown environment exits before listening, naming the refusal", async () => {
  await assert.rejects(startApi({ HELIX_ENVIRONMENT: "bogus" }), /unknown_environment/);
});

test("boot: staging boots and names its environment in the startup log", async () => {
  const api = await startApi({ HELIX_ENVIRONMENT: "staging" });
  try {
    assert.match(api.log(), /environment=staging/);
  } finally {
    await api.stop();
  }
});
