// In-place upgrade for the documented systemd Portal. Run from a trusted, unpacked release.
import * as fs from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const root = dirname(fileURLToPath(import.meta.url));
const release = join(root, "release");
const read = file => fs.readFileSync(file, "utf8");
const hash = data => createHash("sha256").update(data).digest("hex");
const manifest = JSON.parse(read(join(root, "manifest.json")));
function verifyTree(dir, prefix = "") {
  for (const name of fs.readdirSync(dir)) {
    const path = join(dir, name), id = prefix + name, stat = fs.lstatSync(path);
    if (stat.isDirectory()) verifyTree(path, id + "/");
    else if (id !== "manifest.json") {
      assert(stat.isFile() && hash(fs.readFileSync(path)) === manifest[id], "Unexpected or modified file " + id);
      delete manifest[id];
    }
  }
}
verifyTree(root);
assert(!Object.keys(manifest).length, "Incomplete package");
for (const name of ["main.mjs","web/portal/index.html","migrations/0013_bar_monitor.sql"])
  assert(fs.statSync(join(release,name)).isFile());
execFileSync(process.execPath, ["--check", join(release, "main.mjs")]);
console.log("Package checks passed");
if (process.argv[2] === "--check") process.exit(0);
assert(process.platform === "linux" && process.getuid() === 0 && process.argv[2] === "--apply",
  "Use --check or run as root on the existing Linux Portal with --apply");
const app = "/opt/forkflow-portal", data = "/var/lib/forkflow-portal", db = join(data,"licensing.db");
const config = "/etc/forkflow-portal/env", keys = "/etc/forkflow-portal/bar-regulations";
const service = "forkflow-portal";
const ctl = (...args) => execFileSync("systemctl", [...args,service], {encoding:"utf8"}).trim();
const running = () => {
  const pid = Number(ctl("show","-p","MainPID","--value"));
  assert(pid > 1, "Portal must be running");
  return Object.fromEntries(read("/proc/" + pid + "/environ").split("\0").filter(Boolean)
    .map(line => [line.slice(0,line.indexOf("=")),line.slice(line.indexOf("=")+1)]));
};
const env = running();
assert(env.DATA_DIR === data && !env.MIGRATIONS_DIR && !env.PORTAL_DIST && (env.PORT || "8787") === "8787",
  "Unexpected data, port or application paths");
assert(ctl("show","-p","EnvironmentFiles","--value").includes(config), "Unexpected environment file");
assert(fs.lstatSync(config).isFile() && fs.lstatSync(db).isFile());
const owner = fs.statSync(db);
const serviceIdentity = fs.statSync("/proc/" + Number(ctl("show","-p","MainPID","--value")));
assert(serviceIdentity.uid === 0 || serviceIdentity.gid === owner.gid, "Unexpected service group");
const Database = createRequire(join(app,"main.mjs"))("better-sqlite3");
const migrations = fs.readdirSync(join(release,"migrations")).filter(n => n.endsWith(".sql")).sort();
function checkDatabase(path, rehearse) {
  const conn = new Database(path, {fileMustExist:true, readonly:!rehearse});
  try {
    const done = conn.prepare("SELECT name FROM _migrations").all().map(r => r.name);
    assert(done.every(n => migrations.includes(n)), "Unknown migration, refusing downgrade");
    conn.pragma("foreign_keys = ON");
    for (const name of migrations) if (!done.includes(name)) {
      assert(rehearse, "Missing migration " + name);
      conn.transaction(() => conn.exec(read(join(release,"migrations",name))))();
    }
    assert(conn.pragma("quick_check",{simple:true}) === "ok");
    for (const name of ["bar_sources","bar_bulletins","bar_outlet_reports"]) conn.prepare("SELECT 1 FROM " + name + " LIMIT 1").get();
  } finally { conn.close(); }
}
const secret = name => env[name] ?? (env[name+"_FILE"] ? read(env[name+"_FILE"]).trim() : "");
const publicBytes = pem => {
  const key = createPrivateKey(pem);
  assert(key.asymmetricKeyType === "ed25519", "Expected Ed25519");
  return createPublicKey(key).export({type:"spki",format:"der"});
};
const licence = publicBytes(secret("LICENSE_SIGNING_KEY"));
const existing = secret("BAR_SIGNING_KEY");
if (!existing) {
  const live = new Database(db,{readonly:true,fileMustExist:true});
  try {
    const table = live.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bar_bulletins'").get();
    assert(!table || !live.prepare("SELECT 1 FROM bar_bulletins LIMIT 1").get(),
      "Existing bulletins detected. Restore the original BAR_SIGNING_KEY_FILE before upgrading.");
  } finally { live.close(); }
}
const additions = [];
process.umask(0o077);
if (!fs.existsSync(keys)) fs.mkdirSync(keys,{mode:0o700});
assert(fs.lstatSync(keys).isDirectory() && fs.statSync(keys).uid === 0 && !(fs.statSync(keys).mode & 0o067));
const pem = join(keys,"bar-signing.pem"), pub = join(keys,"bar-public.spki");
if (!existing) {
  assert(!/^\s*BAR_SIGNING_KEY(?:_FILE)?=/m.test(read(config)), "Resolve the empty signing setting first");
  if (!fs.existsSync(pem)) {
    fs.chmodSync(keys,0o700);
    execFileSync(process.execPath,[join(root,"bar-publisher-key.mjs"),keys]);
  }
  assert(fs.lstatSync(pem).isFile() && fs.statSync(pem).uid === 0);
  fs.chownSync(pem,0,owner.gid);
  fs.chmodSync(pem,0o640);
  additions.push("BAR_SIGNING_KEY_FILE=" + pem);
}
const bytes = publicBytes(existing || read(pem));
assert(!licence.equals(bytes), "Use a dedicated regulatory signing key");
if (!fs.existsSync(pub)) fs.writeFileSync(pub,bytes.toString("base64")+"\n",{flag:"wx"});
assert(fs.lstatSync(pub).isFile() && read(pub).trim() === bytes.toString("base64"), "Existing public key mismatch");
fs.chownSync(keys,0,owner.gid);
fs.chmodSync(keys,0o710);
console.log("Publisher SHA256",hash(bytes));
const provider = "/etc/forkflow-portal/openrouter-key";
if (!secret("OPENROUTER_API_KEY") && !/^\s*OPENROUTER_API_KEY(?:_FILE)?=/m.test(read(config)) &&
    fs.existsSync(provider) && fs.lstatSync(provider).isFile() && !(fs.statSync(provider).mode & 0o077) && read(provider).trim())
  additions.push("OPENROUTER_API_KEY_FILE="+provider);

const backup = "/var/backups/forkflow-portal/bar-" + Date.now();
fs.mkdirSync(dirname(backup),{recursive:true});
fs.mkdirSync(backup,{mode:0o700});
console.log("Restricted backup",backup);
const items = ["main.mjs","web","migrations"];
const copy = (from,to) => execFileSync("cp",["-a","--",from,to]);
const sidecars = ["","-wal","-shm"];
let changed = false;
ctl("stop");
try {
  copy(config, join(backup,"env"));
  for (const item of items) copy(join(app,item),join(backup,item));
  for (const suffix of sidecars) if (fs.existsSync(db+suffix)) copy(db+suffix,join(backup,"licensing.db"+suffix));
  const trial = join(backup,"trial.db");
  for (const suffix of ["","-wal"]) if (fs.existsSync(db+suffix)) copy(db+suffix,trial+suffix);
  checkDatabase(trial,true);
  changed = true;
  if (additions.length) fs.appendFileSync(config,"\n"+additions.join("\n")+"\n");
  process.umask(0o022);
  for (const item of items) {
    fs.rmSync(join(app,item),{recursive:true,force:true});
    fs.cpSync(join(release,item),join(app,item),{recursive:true});
  }
  ctl("start");
  let ok = false;
  for (let i=0; i<25 && !ok; i++) {
    await delay(500);
    try {
      const status = async path => (await fetch("http://127.0.0.1:8787/portal/"+path,{redirect:"manual",signal:AbortSignal.timeout(2000)})).status;
      ok = await status("") === 200 && await status("api/regulations/monitor?state=07") === 401;
    } catch {}
  }
  assert(ok,"Portal health check failed");
  const after = running();
  const activeKey = after.BAR_SIGNING_KEY || (after.BAR_SIGNING_KEY_FILE && read(after.BAR_SIGNING_KEY_FILE));
  assert(activeKey && publicBytes(activeKey).equals(bytes), "Publisher setting missing or changed");
  checkDatabase(db,false);
  console.log("Portal healthy. OpenRouter credential",after.OPENROUTER_API_KEY || after.OPENROUTER_API_KEY_FILE ? "configured, untested" : "absent");
} catch (error) {
  if (changed) {
    ctl("stop");
    for (const item of items) {
      fs.rmSync(join(app,item),{recursive:true,force:true});
      copy(join(backup,item),join(app,item));
    }
    copy(join(backup,"env"),config);
    for (const suffix of sidecars) {
      fs.rmSync(db+suffix,{force:true});
      const saved = join(backup,"licensing.db"+suffix);
      if (fs.existsSync(saved)) copy(saved,db+suffix);
    }
  }
  ctl("start");
  throw error;
}
