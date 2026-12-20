// Rejects requests whose Host isn't localhost/127.0.0.1 (tests preserveHost).
const http = require("node:http");
const port = Number(process.env.PORT || 3000);
http
  .createServer((req, res) => {
    const host = (req.headers.host || "").split(":")[0];
    if (host !== "localhost" && host !== "127.0.0.1") {
      console.error(`Blocked request. This host ("${host}") is not allowed.`);
      res.statusCode = 403;
      return res.end(`Blocked request. This host ("${host}") is not allowed.\n`);
    }
    res.end("host-checker ok\n");
  })
  .listen(port, "127.0.0.1", () => console.log(`Local: http://localhost:${port}/`));
