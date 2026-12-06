import { config } from "./config.ts";
import { GameData } from "./game/gameData.ts";
import { RunController } from "./runs.ts";
import { startApi } from "./api.ts";

if (!config.llmApiKey) {
  console.error("No LLM key: set OPENROUTER_API_KEY (or LLM_API_KEY)");
  process.exit(1);
}

// a stray rejected promise (e.g. a timer's async tick) must not take the 24/7 service down
process.on("unhandledRejection", (e) => console.error("unhandled rejection", e));

const gd = new GameData();
const runs = new RunController(config, gd);
startApi(config.port, runs, gd, config.controlToken, { maxSseClients: config.sseMaxClients });
if (config.autostart) runs.start();
else console.log("AUTOSTART=0: idle until POST /api/start?token=...");

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  // the agents save their state once the game clock reports paused (about a second at most); then exit
  void runs.shutdown().catch((e) => console.error("shutdown failed", e)).finally(() => setTimeout(() => process.exit(0), 300));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
