/**
 * FBSI (FBSuperintelligence) production composition root.
 * Wires SQLite persistence, Yahoo/SEC market data, OpenAI Responses LLM adapter,
 * marks stale interrupted jobs as Failed, serves HTTP via @hono/node-server,
 * and handles SIGINT/SIGTERM gracefully.
 */

import { serve } from "@hono/node-server";
import { createOpenAiResponsesAdapter } from "../adapters/llm/index.js";
import { createMarketDataAdapter } from "../adapters/market/index.js";
import { openSqliteStore } from "../adapters/storage/index.js";
import { createSystemClock } from "../ports/index.js";
import { BRAND_FULL, BRAND_SHORT } from "../shared/constants.js";
import { BUILTIN_STRATEGY_PRESETS, DEFAULT_PROMPTS } from "../steps/index.js";
import { createAppRuntime } from "./app.js";

function parsePort(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? "8787", 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
    return 8787;
  }
  return parsed;
}

export function startServer() {
  const clock = createSystemClock();
  const store = openSqliteStore(undefined, clock, {
    defaultPrompts: DEFAULT_PROMPTS,
    builtinStrategies: BUILTIN_STRATEGY_PRESETS,
  });
  const market = createMarketDataAdapter({ clock });
  const llm = createOpenAiResponsesAdapter();

  const runtime = createAppRuntime({
    store,
    market,
    llm,
    clock,
  });

  const recovered = runtime.markStaleActiveJobs();
  if (recovered > 0) {
    console.info(`[${BRAND_SHORT}] Marked ${recovered} interrupted job(s) as Failed.`);
  }

  const port = parsePort(process.env.PORT);
  const hostname = process.env.HOST ?? "0.0.0.0";

  const server = serve(
    {
      fetch: runtime.app.fetch,
      port,
      hostname,
    },
    (info) => {
      console.info(
        `[${BRAND_SHORT}] ${BRAND_FULL} server listening on http://${info.address}:${info.port}`,
      );
    },
  );

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    console.info(`[${BRAND_SHORT}] Received ${signal}, shutting down gracefully...`);
    await runtime.shutdown();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    store.close();
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  return { server, runtime, store };
}

startServer();
