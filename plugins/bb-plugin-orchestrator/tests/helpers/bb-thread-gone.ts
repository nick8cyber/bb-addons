import { readFileSync } from "node:fs";

export interface BbThreadGoneFixture {
  bbVersion: string;
  call: string;
  cliCommand: string;
  status: number;
  error: {
    name: string;
    message: string;
    code: string;
    status: number;
    body: {
      code: string;
      message: string;
    };
  };
}

export const BB_THREAD_GONE_FIXTURE: BbThreadGoneFixture = JSON.parse(
  readFileSync(new URL("../fixtures/bb-thread-gone.json", import.meta.url), "utf8"),
) as BbThreadGoneFixture;

export interface BbHttpErrorLike extends Error {
  code: string;
  status: number;
  body: { code: string; message: string };
}

/**
 * Builds a BbHttpError-shaped Error from the recorded BB 0.52 fixture (§46.3).
 * Defaults to the real BB 0.52 code (`thread_not_found`); pass `"not_found"`
 * for the legacy-compatibility test case.
 */
export function makeBbThreadGoneError(
  code: string = BB_THREAD_GONE_FIXTURE.error.code,
): BbHttpErrorLike {
  const err = new Error(BB_THREAD_GONE_FIXTURE.error.message);
  err.name = BB_THREAD_GONE_FIXTURE.error.name;
  return Object.assign(err, {
    code,
    status: BB_THREAD_GONE_FIXTURE.error.status,
    body: { ...BB_THREAD_GONE_FIXTURE.error.body, code },
  });
}
