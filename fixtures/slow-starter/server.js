// Listens only after SLOW_MS (default 20s): tests the readiness timeout UI.
const http = require("node:http");
const port = Number(process.env.PORT || 3000);
const delay = Number(process.env.SLOW_MS || 20000);
console.log(`warming up for ${delay}ms…`);
setTimeout(() => {
  http.createServer((_, res) => res.end("slow ok\n")).listen(port, "127.0.0.1", () =>
    console.log(`ready on http://localhost:${port}/`),
  );
}, delay);
