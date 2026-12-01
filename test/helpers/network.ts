import { setupNetwork } from "@msw/cloudflare";

/**
 * The one outbound-network mock shared by all tests. Enabled in test/setup.ts; tests add handlers
 * with `network.use(...)`. Any outbound request without a handler fails the test.
 */
export const network = setupNetwork();
network.configure({ onUnhandledFrame: "error" });
