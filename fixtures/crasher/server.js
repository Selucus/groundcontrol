// Exits with code 1 after 2s: tests crash-loop handling.
console.log("starting… (will crash in 2s)");
setTimeout(() => {
  console.error("fatal: something went wrong");
  process.exit(1);
}, 2000);
