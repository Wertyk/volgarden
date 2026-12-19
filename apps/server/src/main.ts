import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { compose } from "./composition";
import { InvalidConfig } from "./config";
import { type Entry, failure, reason } from "./log";
import { shutdown } from "./loop";

type Message = "ready" | "shutdown" | "uncaught" | "rejection" | "server_error" | "startup_failed";
function log(entry: Entry | { event: Message; reason?: string }) {
  console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));
}
process.on("uncaughtException", (error) => log({ event: "uncaught", reason: reason(error) }));
process.on("unhandledRejection", (error) => log({ event: "rejection", reason: reason(error) }));

async function main() {
  const service = await compose(process.env, log);
  const server = createServer(
    getRequestListener(service.app.fetch, {
      overrideGlobalObjects: false,
      errorHandler: (error) => {
        log(failure("request_failed", "request", service.seasonId(), error));
        return new Response(null, { status: 400 });
      },
    }),
  );
  server.on("error", (error) => {
    log({ event: "server_error", reason: reason(error) });
    if (!server.listening) process.exit(1);
  });
  let closing = false;
  const terminate = async () => {
    if (closing) return;
    closing = true;
    log({ event: "shutdown" });
    try {
      await shutdown(
        async () => {
          const closed = new Promise<void>((resolve) => server.close(() => resolve()));
          await Promise.all([closed, service.stop()]);
        },
        () => server.closeAllConnections(),
      );
      service.dispose();
      process.exit(0);
    } catch (error) {
      log({ event: "server_error", reason: reason(error) });
      process.exit(1);
    }
  };
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  server.listen(service.port, "0.0.0.0", () => {
    service.start();
    log({ event: "ready" });
  });
}
main().catch((error) => {
  if (error instanceof InvalidConfig)
    console.error(JSON.stringify({ event: "configuration", message: error.message }));
  else log({ event: "startup_failed", reason: reason(error) });
  process.exit(1);
});
