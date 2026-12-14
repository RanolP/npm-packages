#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolveBinary } from "../dist/binary.js";

const result = spawnSync(resolveBinary(), process.argv.slice(2), { stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? (result.signal ? 128 : 1));
