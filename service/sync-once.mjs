// Runs one incremental synchronization cycle for launchd diagnostics and manual refreshes.
import { runDiscovery } from "./discovery-service.mjs";

runDiscovery()
  .then((result) => {
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  })
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
