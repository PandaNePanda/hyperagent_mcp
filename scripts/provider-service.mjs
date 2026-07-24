#!/usr/bin/env node
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pidFile = resolve(root, ".hyperagent-provider.pid");
const logFile = resolve(root, ".hyperagent-provider.log");
const entry = resolve(root, "dist/src/provider-server.js");
const healthUrl = `http://127.0.0.1:${process.env.HYPERAGENT_PROVIDER_PORT || "18457"}/health`;

function readPid() {
  if (!existsSync(pidFile)) return undefined;
  const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function healthy() {
  try {
    const response = await fetch(healthUrl);
    return response.ok;
  } catch {
    return false;
  }
}

async function start() {
  const oldPid = readPid();
  if (oldPid && running(oldPid) && await healthy()) {
    console.log(`Hyperagent provider is already running (pid ${oldPid})`);
    return;
  }
  if (existsSync(pidFile)) unlinkSync(pidFile);
  const log = openSync(logFile, "a");
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    detached: true,
    env: {
      ...process.env,
      HYPERAGENT_COOKIES_FILE: process.env.HYPERAGENT_COOKIES_FILE || resolve(root, "cookies.md"),
    },
    stdio: ["ignore", log, log],
  });
  child.unref();
  closeSync(log);
  writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await healthy()) {
      console.log(`Hyperagent provider started (pid ${child.pid})`);
      return;
    }
    if (!running(child.pid)) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`Hyperagent provider failed to start; inspect ${logFile}`);
}

async function stop() {
  const pid = readPid();
  if (!pid || !running(pid)) {
    if (existsSync(pidFile)) unlinkSync(pidFile);
    console.log("Hyperagent provider is not running");
    return;
  }
  process.kill(pid, "SIGTERM");
  for (let attempt = 0; attempt < 50 && running(pid); attempt += 1) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  if (existsSync(pidFile)) unlinkSync(pidFile);
  console.log("Hyperagent provider stopped");
}

async function status() {
  const pid = readPid();
  if (pid && running(pid) && await healthy()) {
    console.log(`Hyperagent provider is running (pid ${pid})`);
    return;
  }
  console.log("Hyperagent provider is not running");
  process.exitCode = 1;
}

const command = process.argv[2];
if (command === "start") await start();
else if (command === "stop") await stop();
else if (command === "status") await status();
else throw new Error("Usage: provider-service.mjs <start|stop|status>");
