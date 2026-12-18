// A CommonJS package module that requires a Node built-in of the days isolate.
const EventEmitter = require("node:events");

let count = 0;
exports.events = new EventEmitter();
exports.increment = () => {
  count += 1;
  exports.events.emit("count", count);
  return count;
};
