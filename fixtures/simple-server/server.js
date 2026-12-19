// Honours PORT and prints a Vite-style "Local:" line.
const http = require("node:http");
const port = Number(process.env.PORT || 3000);
http
  .createServer((req, res) => res.end(`simple-server ok ${req.url}\n`))
  .listen(port, "127.0.0.1", () => console.log(`  ➜  Local:   http://localhost:${port}/`));
