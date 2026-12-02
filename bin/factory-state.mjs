import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function factoryStateDir() {
  return resolve(process.env.FACTORY_STATE_DIR || join(homedir(), ".local", "state", "cf-saas-factory"));
}

export function requireExternalState(directory, path = factoryStateDir()) {
  const within = relative(directory, path);
  if (!within || (!isAbsolute(within) && within.split(/[\\/]/)[0] !== "..")) {
    throw new Error("Keep FACTORY_STATE_DIR outside the app checkout.");
  }
}

export function privateDirectory(directory) {
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.mode & 0o077))) {
    throw new Error(`Use a private directory with mode 0700 for factory state: ${directory}`);
  }
}

export function privateDatabase(path) {
  privateDirectory(dirname(path));
  const fd = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND |
    (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
  closeSync(fd);
  const stat = lstatSync(path);
  if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077))) {
    throw new Error(`Use a private regular file with mode 0600 for factory state: ${path}`);
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 0");
  return db;
}

export async function readState(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function writeState(path, data) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function openRunnerState(directory, instance, origin) {
  const root = factoryStateDir();
  requireExternalState(directory, root);
  privateDirectory(root);
  const digest = createHash("sha256").update(JSON.stringify([directory, origin, instance])).digest("hex").slice(0, 24);
  const path = join(root, `app-${instance}-${digest}`);
  const db = privateDatabase(join(path, "runner-lock.sqlite"));
  try {
    // An OS-backed lock releases on a crash, including SIGKILL.
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if ((error.errcode & 255) === 5) throw new Error("A factory runner is already active for this checkout.");
      throw error;
    }
    const identity = join(path, "identity.json");
    let saved = await readState(identity);
    if (!saved) {
      saved = { runnerId: randomUUID() };
      await writeState(identity, saved);
    }
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(saved.runnerId)) {
      throw new Error("Invalid local factory runner identity.");
    }
    return { path, runnerId: saved.runnerId, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
