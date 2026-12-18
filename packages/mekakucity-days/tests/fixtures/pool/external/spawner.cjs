// A CommonJS package module that requires a Node built-in the days isolate lacks, only when called.
exports.ready = true;
exports.spawn = () => require("node:child_process").spawn("true");
