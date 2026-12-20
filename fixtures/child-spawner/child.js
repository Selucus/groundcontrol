const http = require("node:http");
const port = Number(process.env.PORT || 3000);
process.on("SIGINT", () => {}); // stubborn: ignores SIGINT
http.createServer((_, res) => res.end("child ok\n")).listen(port, "127.0.0.1", () => {
  console.log(`child ${process.pid} listening on http://localhost:${port}/`);
});
