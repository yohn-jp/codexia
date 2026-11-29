import { start } from "@codexia/api";

// Node bootstrap and static API module loading precede this first observation.
console.info(`CODEXIA_API_STARTUP_V1 phase=launch_entry uptime_ms=${Math.round(process.uptime() * 1000)}`);

try {
  let server;
  let shutdownRequested = false;
  let shutdownStarted = false;

  const shutdown = () => {
    shutdownRequested = true;
    if (!server || shutdownStarted) return;
    shutdownStarted = true;
    server.close((error) => {
      if (error) {
        console.error("Codexia shutdown failed");
        process.exitCode = 1;
      } else {
        console.info("Codexia shutdown complete");
      }
    });
  };

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  server = await start();
  if (shutdownRequested) shutdown();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Codexia failed to start");
  process.exitCode = 1;
}
