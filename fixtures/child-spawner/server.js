// The parent spawns a detached child that holds the port, then idles.
// Tests tree-kill and orphan cleanup: killing only the parent leaves the port held.
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, [require.resolve("./child.js")], {
  stdio: "inherit",
  detached: true,
  env: process.env,
});
console.log(`parent ${process.pid} spawned child ${child.pid}`);
process.on("SIGINT", () => process.exit(0)); // exits without killing the child
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1 << 30);
