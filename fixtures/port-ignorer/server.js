// Ignores PORT and always listens on a fixed port (tests drift detection).
const http = require("node:http");
const port = Number(process.env.FIXED_PORT || 4987);
http.createServer((_, res) => res.end("port-ignorer ok\n")).listen(port, "127.0.0.1", () =>
  console.log(`listening on http://localhost:${port}/ (ignoring PORT=${process.env.PORT})`),
);
