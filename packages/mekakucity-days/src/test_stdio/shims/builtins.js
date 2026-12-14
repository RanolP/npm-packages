import * as assert from "node:assert";
import * as assertStrict from "node:assert/strict";
import * as asyncHooks from "node:async_hooks";
import * as buffer from "node:buffer";
import * as childProcess from "node:child_process";
import * as consoleModule from "node:console";
import * as crypto from "node:crypto";
import * as diagnosticsChannel from "node:diagnostics_channel";
import * as events from "node:events";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as module from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as perfHooks from "node:perf_hooks";
import * as processModule from "node:process";
import * as querystring from "node:querystring";
import * as readline from "node:readline";
import * as stream from "node:stream";
import * as streamPromises from "node:stream/promises";
import * as stringDecoder from "node:string_decoder";
import * as timers from "node:timers";
import * as timersPromises from "node:timers/promises";
import * as tty from "node:tty";
import * as url from "node:url";
import * as util from "node:util";
import * as v8 from "node:v8";
import * as vm from "node:vm";
import * as workerThreads from "node:worker_threads";
import * as zlib from "node:zlib";

const table = {
  assert, "assert/strict": assertStrict, async_hooks: asyncHooks, buffer, child_process: childProcess, console: consoleModule,
  crypto, diagnostics_channel: diagnosticsChannel, events, fs, "fs/promises": fsPromises, module, os, path, perf_hooks: perfHooks,
  process: processModule, querystring, readline, stream, "stream/promises": streamPromises, string_decoder: stringDecoder, timers,
  "timers/promises": timersPromises, tty, url, util, v8, vm, worker_threads: workerThreads, zlib,
};

export function builtin(name) {
  const key = name.startsWith("node:") ? name.slice(5) : name;
  const ns = table[key];
  if (ns === undefined) return undefined;
  return ns.default !== undefined && typeof ns.default === "object" ? Object.assign(ns.default) : ns.default ?? ns;
}

export const names = Object.keys(table);
