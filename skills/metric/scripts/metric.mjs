#!/usr/bin/env node
import { run } from './lib/commands.mjs';

run(process.argv.slice(2)).catch((error) => {
  console.error(`error: ${error?.message ?? error}`);
  process.exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
});
