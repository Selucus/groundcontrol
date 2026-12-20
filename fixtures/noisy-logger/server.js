// Prints ~1,000 lines per second and serves HTTP: tests log batching.
const http = require("node:http");
const port = Number(process.env.PORT || 3000);
http.createServer((_, res) => res.end("noisy ok\n")).listen(port, "127.0.0.1", () =>
  console.log(`listening on http://localhost:${port}/`),
);
let n = 0;
setInterval(() => {
  for (let i = 0; i < 100; i++) console.log(`\x1b[36mline ${++n}\x1b[0m ${"x".repeat(40)}`);
}, 100);
