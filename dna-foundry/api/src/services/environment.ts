/**
 * Environment definition guard (MASTER §14: dev/staging/prod).
 *
 * One host, loopback services today (docs/operations-environments.md).
 * The API refuses to boot — by name, before it listens — when:
 *  - HELIX_ENVIRONMENT names something other than dev|staging|prod
 *    (`unknown_environment`): a typo'd environment that silently ran as
 *    dev would point a "prod" deploy at dev data or vice versa;
 *  - environment is prod and HELIX_INSECURE_COOKIES=1
 *    (`insecure_cookies_in_prod`): that knob exists so http loopback
 *    dev/test sessions work; in prod it would strip the Secure flag
 *    from session cookies on the public door.
 * Unset HELIX_ENVIRONMENT means dev (the local default, unchanged).
 */
export const ENVIRONMENTS = ["dev", "staging", "prod"] as const;
export type EnvironmentName = (typeof ENVIRONMENTS)[number];

export class EnvironmentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "EnvironmentError";
    this.code = code;
  }
}

export function resolveEnvironment(raw: string | undefined = process.env.HELIX_ENVIRONMENT): EnvironmentName {
  const name = (raw ?? "").trim().toLowerCase();
  if (name === "") return "dev";
  if ((ENVIRONMENTS as readonly string[]).includes(name)) return name as EnvironmentName;
  throw new EnvironmentError(
    "unknown_environment",
    `unknown_environment: HELIX_ENVIRONMENT=${JSON.stringify(raw)} is not one of ${ENVIRONMENTS.join(", ")} (refusing to boot)`,
  );
}

export function assertEnvironmentBoot(
  env: NodeJS.ProcessEnv = process.env,
): EnvironmentName {
  const name = resolveEnvironment(env.HELIX_ENVIRONMENT);
  if (name === "prod" && env.HELIX_INSECURE_COOKIES === "1") {
    throw new EnvironmentError(
      "insecure_cookies_in_prod",
      "insecure_cookies_in_prod: HELIX_INSECURE_COOKIES=1 must never be set when HELIX_ENVIRONMENT=prod (refusing to boot)",
    );
  }
  return name;
}
