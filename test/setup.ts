import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { serveTokenVerify } from "./helpers/cloudflare";
import { network } from "./helpers/network";

// Idempotent; storage is per test file, so this runs once per file.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

beforeAll(() => network.enable());
// Every token is accepted unless a test serves another answer (later handlers win).
beforeEach(() => serveTokenVerify());
afterEach(() => network.resetHandlers());
afterAll(() => network.disable());
