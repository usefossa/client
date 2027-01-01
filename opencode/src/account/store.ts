import { Database } from "bun:sqlite";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, scrypt, randomUUID, createHash } from "node:crypto";
import { Keypair, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { defaultSettings, priceFields, validateSettings } from "../inference/routing";
import { defaultRakeback, validateRakeback } from "../inference/rakeback";
import { FossaError, type Account, type Settings, type WalletSecrets } from "../types";
import { walletDirectory } from "./paths";
import { BookingQueue } from "../inference/queue";

const walletQueues = new Map<string, BookingQueue>();
const derive = (passphrase: string, salt: Buffer) => new Promise<Buffer>((resolve, reject) => scrypt(passphrase, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }, (error, key) => error ? reject(error) : resolve(key)));
type Sealed = { protection?: "device" | "passphrase"; salt: string; iv: string; tag: string; ciphertext: string };
export type JournalScope = { program: string; market: string; lane: string; genesis?: string; mint?: string };
const terminalStages = "'settled','released','failed','expired'";
const scopeFields = ["program", "market", "lane", "genesis", "mint"].map(field => `json_extract(state,'$.scope.${field}')`);
const scopeWhere = scopeFields.map(field => `${field}=?`).join(" AND ");
const generationField = "ltrim(json_extract(state,'$.generation'),'0')";
const scopeValues = (scope: JournalScope) => [scope.program, scope.market, scope.lane, scope.genesis ?? "", scope.mint ?? ""];
export interface Pending { textCounterHash?: string; automaticOutput?: number; sourceBodyHash?: string; checkpoint?: string; scope?: JournalScope; providerList?: string; source?: string; rentLamports?: string; previousRequestId?: string; previousResponseFinishedAt?: number; requestGapMs?: number; gapToSubmitMs?: number; gapToProviderMs?: number; modelRequestAt?: number; transportReceivedAt?: number; walletLockMs?: number; recoveryWaitMs?: number; admissionWaitMs?: number; bookingPoolWaitMs?: number; bookingObservedAt?: number; providerDispatchedAt?: number; responseHeadersAt?: number; firstByteAt?: number; responseDoneAt?: number; responseFinishedAt?: number; responseCompleted?: boolean; settlementSlot?: number; settledAt?: number; confirmationMs?: number; reservationConfirmed?: boolean; rejectionStatus?: number; cancelRequested?: boolean; cancelSent?: boolean; id: string; wallet: string; model: string; bodyHash: string; cache?: { messages: number; prefix: string }; kind: string; flow?: string; session: string; booking: string; generation: string; signature: string; transaction: string; expiry: number; reserve: string; stage: string; provider?: string; providerName?: string; endpoint?: string; claimEnd?: number; charge?: string; deposit?: string; withdrawal?: string; refund?: string; feeLamports?: string; processedSlot?: number; startedAt?: number; submittedAt?: number; prepareMs?: number; broadcastMs?: number; processedMs?: number; bookingSource?: "stream" | "rpc"; dispatchStarted?: boolean; providerRequestMs?: number; sendToProviderMs?: number; usage?: { input: number; cached: number; output: number }; created: number; error?: string }

export function validatePassphrase(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length < 3) throw new FossaError("WEAK_PASSPHRASE", "Use a local wallet passphrase of at least 3 characters.");
}

export async function parseKey(value: string) {
  let bytes: Uint8Array;
  try { if (value.trim().startsWith("[")) { const array = JSON.parse(value); if (!Array.isArray(array) || !array.every(item => Number.isInteger(item) && item >= 0 && item <= 255)) throw Error("bytes"); bytes = Uint8Array.from(array); } else bytes = bs58.decode(value.trim()); }
  catch { throw new FossaError("INVALID_KEY", "Enter a Base58 private key or Solana keypair JSON array."); }
  try {
    if (bytes.length === 32) return await Keypair.fromSeed(bytes);
    if (bytes.length === 64) return await Keypair.fromSecretKey(Uint8Array.from(bytes));
    throw new FossaError("INVALID_KEY", "Private key must contain 32 or 64 bytes.");
  } finally { bytes.fill(0); }
}

export class Store {
  readonly db: Database;
  private keys = new Map<string, WalletSecrets>();
  private journalMigrated = false;
  constructor(directory = walletDirectory()) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(directory, 0o700);
    const path = join(directory, "wallets.sqlite"); this.db = new Database(path, { create: true });
    if (process.platform !== "win32") chmodSync(path, 0o600);
    this.db.exec("PRAGMA synchronous=FULL");
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS wallets(id TEXT PRIMARY KEY,address TEXT NOT NULL,name TEXT NOT NULL,sealed TEXT NOT NULL,settings TEXT); CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY,wallet TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS pending_wallet_created ON pending(wallet,created); CREATE TABLE IF NOT EXISTS model_settings(wallet TEXT NOT NULL,model TEXT NOT NULL,settings TEXT NOT NULL,PRIMARY KEY(wallet,model)); CREATE TABLE IF NOT EXISTS locks(wallet TEXT PRIMARY KEY,owner TEXT NOT NULL,pid INTEGER NOT NULL,expires INTEGER NOT NULL)");
    this.migrateJournal();
    this.indexBookingQueries();
  }
  indexBookingQueries() {
    this.db.exec(`CREATE INDEX IF NOT EXISTS pending_active ON pending(wallet,created) WHERE json_extract(state,'$.stage') NOT IN (${terminalStages});
      CREATE INDEX IF NOT EXISTS pending_processed_slot ON pending(wallet,json_extract(state,'$.processedSlot'));
      CREATE INDEX IF NOT EXISTS pending_settlement_slot ON pending(wallet,json_extract(state,'$.settlementSlot'));
      CREATE INDEX IF NOT EXISTS pending_generation ON pending(wallet,${scopeFields.join(",")},length(${generationField}) DESC,${generationField} DESC) WHERE json_extract(state,'$.stage') NOT IN ('failed','expired')`);
  }
  migrateJournal() {
    if (this.journalMigrated) return;
    this.db.exec("CREATE INDEX IF NOT EXISTS pending_scope ON pending(wallet,json_extract(state,'$.scope.program'),json_extract(state,'$.scope.market'),json_extract(state,'$.scope.lane'),created); CREATE INDEX IF NOT EXISTS pending_stage ON pending(wallet,json_extract(state,'$.stage')); CREATE INDEX IF NOT EXISTS pending_history ON pending(wallet,json_extract(state,'$.kind'),json_extract(state,'$.session'),json_extract(state,'$.flow'),created); CREATE INDEX IF NOT EXISTS pending_booking ON pending(wallet,json_extract(state,'$.booking'),json_extract(state,'$.generation'))");
    const rows = this.db.query("SELECT state FROM pending WHERE json_extract(state,'$.scope') IS NULL").all() as { state: string }[];
    for (const saved of rows) {
      try {
        const row = JSON.parse(saved.state) as Pending, tx = Transaction.from(Buffer.from(row.transaction, "base64"));
        if (tx.feePayer?.toString() !== row.wallet || bs58.encode(tx.signatures[0].signature!) !== row.signature) continue;
        const bindings = tx.instructions.flatMap(ix => {
          const native = Object.entries({ 1: "initialize_user", 3: "deposit", 6: "reserve_booking", 10: "withdraw", 26: "initialize_receipt" }).find(([, name]) => Buffer.from(ix.data).subarray(0, 8).equals(createHash("sha256").update(`global:${name}`).digest().subarray(0, 8)));
          const op = native ? Number(native[0]) : ix.data[0], keys = ix.keys, at = op === 6 ? [0, 4, 5] : op === 1 ? native ? [1, 2, 0] : [2, 0, 1] : [3, 10, 26].includes(op) ? [0, 1, 2] : undefined;
          if (!at || !keys[at[2]]?.isSigner || keys[at[2]].pubkey.toString() !== row.wallet) return [];
          if (native) {
            if (keys.length !== ({ 1: 6, 3: 8, 6: 10, 10: 8, 26: 6 } as Record<number, number>)[op]) return [];
            if (op === 6 ? ![124, 163].includes(ix.data.length) || ix.data[ix.data.length - 9] !== 1 || Buffer.from(ix.data).readBigUInt64LE(ix.data.length - 8).toString() !== row.generation : ix.data.length !== ([3, 10].includes(op) ? 16 : 8)) return [];
          } else {
            if ((op === 6 ? ![8, 9].includes(keys.length) : keys.length !== ({ 1: 4, 3: 7, 10: 8, 26: 5 } as Record<number, number>)[op]) || (op !== 6 && ix.data.length !== ([3, 10].includes(op) ? 9 : 1))) return [];
            if (op === 6 && (![108, 116].includes(ix.data.length) || (ix.data.length === 116 ? Buffer.from(ix.data).readBigUInt64LE(108).toString() : "0") !== row.generation)) return [];
          }
          if (op === 6 && keys[6]?.pubkey.toString() !== row.booking) return [];
          if (op === 6 && keys.length >= 9) { if (keys[8].isSigner || keys[8].isWritable) return []; row.providerList = keys[8].pubkey.toString(); }
          return [{ program: ix.programId.toString(), market: keys[at[0]].pubkey.toString(), lane: keys[at[1]].pubkey.toString() }];
        });
        if (!bindings.length || bindings.some(value => JSON.stringify(value) !== JSON.stringify(bindings[0]))) continue;
        row.scope = bindings[0];
        const transfer = tx.instructions.flatMap(ix => {
          if (ix.programId.toString() !== row.scope!.program) return [];
          const data = Buffer.from(ix.data), nativeDeposit = data.subarray(0, 8).equals(createHash("sha256").update("global:deposit").digest().subarray(0, 8));
          const nativeWithdraw = data.subarray(0, 8).equals(createHash("sha256").update("global:withdraw").digest().subarray(0, 8));
          if (!nativeDeposit && !nativeWithdraw && ![3, 10].includes(data[0])) return [];
          return [{ source: ix.keys[nativeDeposit || data[0] === 3 ? 3 : 4]?.pubkey.toString(), mint: ix.keys[nativeDeposit ? 6 : 5]?.pubkey.toString() }];
        })[0];
        if (transfer) { row.source = transfer.source; row.scope.mint = transfer.mint; }
        this.put(row);
      } catch { /* retain unknown legacy journals for explicit recovery; never guess their lane. */ }
    }
    this.journalMigrated = true;
  }
  private deviceKey(create = false) {
    const path = join(dirname(this.db.filename), "device.key");
    if (create) {
      let fd: number | undefined;
      const bytes = randomBytes(32);
      try { fd = openSync(path, "wx", 0o600); writeFileSync(fd, bytes); fsyncSync(fd); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      finally { bytes.fill(0); if (fd !== undefined) closeSync(fd); }
    }
    let key: Buffer;
    try { key = readFileSync(path); }
    catch { throw new FossaError("DEVICE_KEY_MISSING", "Local encryption key is missing. Restore this computer's wallet backup."); }
    if (key.length !== 32) { key.fill(0); throw new FossaError("DEVICE_KEY_INVALID", "Local encryption key is damaged. Restore this computer's wallet backup."); }
    if (process.platform !== "win32") chmodSync(path, 0o600);
    return key;
  }
  security(id: string) {
    const row = this.db.query("SELECT sealed FROM wallets WHERE id=?").get(id) as { sealed: string } | null;
    if (!row) throw new FossaError("WALLET_MISSING", "Wallet is unavailable on this PC. Connect Fossa again.");
    return { protected: (JSON.parse(row.sealed) as Sealed).protection !== "device", unlocked: this.unlocked(id) };
  }
  async autoUnlock(id: string) { if (!this.unlocked(id) && !this.security(id).protected) await this.unlock(id); }
  async protect(account: Account, passphrase?: string) {
    await this.autoUnlock(account.walletId);
    await this.save(account, this.secrets(account.walletId), passphrase);
  }
  async save(account: Account, secrets: WalletSecrets, passphrase?: string, signal?: AbortSignal) {
    if (passphrase !== undefined) validatePassphrase(passphrase);
    const salt = randomBytes(32), iv = randomBytes(12);
    const plain = Buffer.from(JSON.stringify(secrets));
    let key: Buffer | undefined;
    try {
      key = passphrase === undefined ? this.deviceKey(true) : await derive(passphrase, salt);
      const cipher = createCipheriv("aes-256-gcm", key, iv); cipher.setAAD(Buffer.from(account.walletId));
      const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
      const sealed: Sealed = { protection: passphrase === undefined ? "device" : "passphrase", salt: salt.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: encrypted.toString("base64") };
      signal?.throwIfAborted();
      this.db.query("INSERT INTO wallets(id,address,name,sealed) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET address=excluded.address,name=excluded.name,sealed=excluded.sealed").run(account.walletId, account.wallet, account.name, JSON.stringify(sealed));
      const copy = JSON.parse(plain.toString()) as WalletSecrets; this.lock(account.walletId); this.keys.set(account.walletId, copy);
    } finally { key?.fill(0); plain.fill(0); }
  }
  async unlock(id: string, passphrase?: string) {
    const row = this.db.query("SELECT sealed,address FROM wallets WHERE id=?").get(id) as { sealed: string; address: string } | null;
    if (!row) throw new FossaError("WALLET_MISSING", "Wallet is unavailable on this PC. Connect Fossa again.");
    const sealed = JSON.parse(row.sealed) as Sealed;
    if (sealed.protection !== "device" && passphrase === undefined) throw new FossaError("WALLET_LOCKED", "Enter your passphrase to unlock this wallet.");
    const key = sealed.protection === "device" ? this.deviceKey() : await derive(passphrase!, Buffer.from(sealed.salt, "base64"));
    let plain: Buffer | undefined;
    try {
      const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64")); cipher.setAAD(Buffer.from(id)); cipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
      plain = Buffer.concat([cipher.update(Buffer.from(sealed.ciphertext, "base64")), cipher.final()]);
      const secrets = JSON.parse(plain.toString()) as WalletSecrets;
      const owner = await Keypair.fromSecretKey(Uint8Array.from(secrets.owner));
      if (owner.publicKey.toBase58() !== row.address) throw Error("identity");
      owner.secretKey.fill(0); this.lock(id); this.keys.set(id, secrets);
    } catch { throw new FossaError("WALLET_LOCKED", "Incorrect passphrase or damaged local wallet."); }
    finally { key.fill(0); plain?.fill(0); }
  }
  secrets(id: string) { const value = this.keys.get(id); if (!value) throw new FossaError("WALLET_LOCKED", "Enter your passphrase to unlock your Fossa wallet, then send your message again."); return value; }
  unlocked(id: string) { return this.keys.has(id); }
  lock(id?: string) { for (const [key, secrets] of this.keys) if (!id || key === id) { secrets.owner.fill(0); secrets.lane?.fill(0); Object.values(secrets.bookings).forEach(value => value.fill(0)); this.keys.delete(key); } }
  lockProtected() { for (const id of this.keys.keys()) if (this.security(id).protected) this.lock(id); }
  wallets() { return this.db.query("SELECT id,address,name FROM wallets ORDER BY name").all() as { id: string; address: string; name: string }[]; }
  bookingPool(id: string): { target?: number; addresses: string[] } {
    const row = this.db.query("SELECT json_extract(settings,'$.bookingPool') AS pool FROM wallets WHERE id=?").get(id) as { pool: string | null } | null;
    return row?.pool ? JSON.parse(row.pool) : { addresses: [] };
  }
  saveBookingPool(id: string, pool: { target?: number; addresses: string[] }) {
    this.db.query("UPDATE wallets SET settings=json_set(coalesce(settings,'{}'),'$.bookingPool',json(?)) WHERE id=?").run(JSON.stringify(pool), id);
  }
  deleteWallet(id: string) {
    const wallet = this.wallets().find(wallet => wallet.id === id);
    if (!wallet) return [];
    const ids = this.wallets().filter(row => row.address === wallet.address).map(row => row.id);
    this.db.transaction(() => {
      if (this.pending(wallet.address, undefined, true).length) throw new FossaError("WALLET_BUSY", "Recover pending transactions before deleting this wallet.");
      const rakeback = this.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='rakeback_settings'").get();
      for (const key of ids) {
        this.db.query("DELETE FROM wallets WHERE id=?").run(key);
        this.db.query("DELETE FROM model_settings WHERE wallet=?").run(key);
        if (rakeback) this.db.query("DELETE FROM rakeback_settings WHERE wallet=?").run(key);
      }
    }).immediate();
    ids.forEach(key => this.lock(key));
    return ids;
  }
  settings(id: string, model: string, aliases: string[] = []) {
    const read = (name: string) => this.db.query("SELECT settings FROM model_settings WHERE wallet=? AND model=?").get(id, name) as { settings: string } | null;
    const row = read(model) ?? aliases.map(read).find(Boolean);
    if (row) {
      const saved = JSON.parse(row.settings);
      if (!("minimumBookingRate" in saved) && saved.desiredConcurrency === 1) saved.desiredConcurrency = null;
      return validateSettings(saved);
    }
    const legacy = this.db.query("SELECT settings FROM wallets WHERE id=?").get(id) as { settings: string | null } | null;
    const old = legacy?.settings ? JSON.parse(legacy.settings) : {};
    return validateSettings(Object.fromEntries(["minSpeed", ...priceFields].filter(key => old[key] !== undefined).map(key => [key, old[key]])), defaultSettings);
  }
  configuredModels(wallet: string) {
    return (this.db.query("SELECT model FROM model_settings WHERE wallet=?").all(wallet) as { model: string }[]).map(row => row.model);
  }
  setSettings(id: string, model: string, value: Settings) { this.db.query("INSERT INTO model_settings VALUES(?,?,?) ON CONFLICT(wallet,model) DO UPDATE SET settings=excluded.settings").run(id, model, JSON.stringify(validateSettings(value))); }
  rakeback(id: string) {
    this.db.exec("CREATE TABLE IF NOT EXISTS rakeback_settings(wallet TEXT PRIMARY KEY,settings TEXT NOT NULL,last_run INTEGER NOT NULL DEFAULT 0)");
    const row = this.db.query("SELECT settings,last_run FROM rakeback_settings WHERE wallet=?").get(id) as { settings: string; last_run: number } | null;
    return { settings: row ? validateRakeback(JSON.parse(row.settings)) : { ...defaultRakeback }, lastRun: row?.last_run ?? 0 };
  }
  setRakeback(id: string, patch: unknown) {
    const value = validateRakeback(patch, this.rakeback(id).settings);
    this.db.query("INSERT INTO rakeback_settings(wallet,settings) VALUES(?,?) ON CONFLICT(wallet) DO UPDATE SET settings=excluded.settings").run(id, JSON.stringify(value));
    return value;
  }
  rakebackRan(id: string) { this.setRakeback(id, {}); this.db.query("UPDATE rakeback_settings SET last_run=? WHERE wallet=?").run(Date.now(), id); }
  pending(wallet?: string, scope?: JournalScope, active = false) {
    const where = [...(wallet ? ["wallet=?"] : []), ...(scope ? [scopeWhere] : []), ...(active ? [`json_extract(state,'$.stage') NOT IN (${terminalStages})`] : [])];
    return (this.db.query(`SELECT state FROM pending${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created,rowid`).all(...(wallet ? [wallet] : []), ...(scope ? scopeValues(scope) : [])) as { state: string }[]).map(row => JSON.parse(row.state) as Pending);
  }
  legacy(wallet: string) {
    return (this.db.query(`SELECT state FROM pending WHERE wallet=? AND (json_extract(state,'$.scope.genesis') IS NULL OR json_extract(state,'$.scope.mint') IS NULL) AND json_extract(state,'$.stage') NOT IN (${terminalStages})`).all(wallet) as { state: string }[]).map(row => JSON.parse(row.state) as Pending);
  }
  accounting(wallet: string, slot: number, genesis?: string) {
    return (this.db.query(`SELECT state FROM pending WHERE rowid IN (
      SELECT rowid FROM pending WHERE wallet=? AND json_extract(state,'$.processedSlot')>?
      UNION SELECT rowid FROM pending WHERE wallet=? AND json_extract(state,'$.settlementSlot')>?
      UNION SELECT rowid FROM pending WHERE wallet=? AND json_extract(state,'$.processedSlot') IS NULL AND json_extract(state,'$.stage') NOT IN (${terminalStages})
    ) AND json_extract(state,'$.stage') NOT IN ('failed','expired')${genesis ? " AND json_extract(state,'$.scope.genesis')=?" : ""} ORDER BY created`).all(wallet, slot, wallet, slot, wallet, ...(genesis ? [genesis] : [])) as { state: string }[]).map(row => JSON.parse(row.state) as Pending);
  }
  history(wallet: string, scope?: JournalScope) {
    return this.db.query(`SELECT id,json_extract(state,'$.booking') AS booking,json_extract(state,'$.generation') AS generation,json_extract(state,'$.charge') AS charge,json_extract(state,'$.stage') AS stage FROM pending WHERE wallet=? AND json_extract(state,'$.kind')='inference'${scope ? ` AND ${scopeWhere}` : ""}`).all(wallet, ...(scope ? scopeValues(scope) : [])) as { id: string; booking: string; generation: string; charge?: string; stage: string }[];
  }
  generation(wallet: string, scope: JournalScope) {
    const row = this.db.query(`SELECT ${generationField} AS generation FROM pending WHERE wallet=? AND ${scopeWhere} AND json_extract(state,'$.stage') NOT IN ('failed','expired') ORDER BY length(${generationField}) DESC,${generationField} DESC LIMIT 1`).get(wallet, ...scopeValues(scope)) as { generation: string } | null;
    return BigInt(row?.generation || "0");
  }
  cacheHistory(wallet: string, session: string, flow: string, model: string, scope?: JournalScope) {
    return this.db.query(`SELECT state FROM pending WHERE wallet=? AND json_extract(state,'$.kind')='inference' AND json_extract(state,'$.session')=? AND json_extract(state,'$.flow')=? AND json_extract(state,'$.model')=? AND json_extract(state,'$.stage') IN ('settling','settled')${scope ? ` AND ${scopeWhere}` : ""} ORDER BY created DESC,rowid DESC`).iterate(wallet, session, flow, model, ...(scope ? scopeValues(scope) : []));
  }
  request(id: string, wallet: string, scope?: JournalScope) {
    const row = this.db.query(`SELECT state FROM pending WHERE id=? AND wallet=?${scope ? ` AND ${scopeWhere}` : ""}`).get(id, wallet, ...(scope ? scopeValues(scope) : [])) as { state: string } | null;
    return row ? JSON.parse(row.state) as Pending : undefined;
  }
  booking(wallet: string, booking: string, generation: string, scope?: JournalScope) {
    const row = this.db.query(`SELECT state FROM pending WHERE wallet=? AND json_extract(state,'$.booking')=? AND json_extract(state,'$.generation')=?${scope ? ` AND ${scopeWhere}` : ""} LIMIT 1`).get(wallet, booking, generation, ...(scope ? scopeValues(scope) : [])) as { state: string } | null;
    return row ? JSON.parse(row.state) as Pending : undefined;
  }
  previousInference(id: string, wallet: string, session: string, flow: string, scope?: JournalScope) {
    const row = this.db.query(`SELECT state FROM pending WHERE wallet=? AND id<>? AND json_extract(state,'$.kind')='inference' AND json_extract(state,'$.session')=? AND json_extract(state,'$.flow')=?${scope ? ` AND ${scopeWhere}` : ""} ORDER BY created DESC,rowid DESC LIMIT 1`).get(wallet, id, session, flow, ...(scope ? scopeValues(scope) : [])) as { state: string } | null;
    return row ? JSON.parse(row.state) as Pending : undefined;
  }
  put(value: Pending) { this.db.transaction(() => this.savePending(value)).immediate(); }
  archiveFailed(value: Pending) {
    this.db.transaction(() => {
      const current = this.request(value.id, value.wallet, value.scope);
      if (!current || current.stage !== "failed" || current.signature !== value.signature) throw new FossaError("RECOVERY_PENDING", "Transaction outcome changed before retry. Preserve the journal and recover first.");
      this.savePending({ ...current, id: `${current.id}:failed:${current.signature}` });
      this.db.query("DELETE FROM pending WHERE id=? AND wallet=?").run(current.id, current.wallet);
    }).immediate();
  }
  private savePending(value: Pending) {
    const saved = this.db.query("SELECT state FROM pending WHERE id=?").get(value.id) as { state: string } | null;
    const previous = saved ? JSON.parse(saved.state) as Pending : undefined;
    if (previous) {
      if (["signature", "transaction", "expiry", "bodyHash", "model"].some(key => previous[key as keyof Pending] !== value[key as keyof Pending])) throw new FossaError("JOURNAL_CHANGED", "Saved signed transaction changed. Preserve its original bytes and recover before retrying.");
      if (previous.wallet !== value.wallet || previous.booking !== value.booking || previous.generation !== value.generation || previous.scope && value.scope && Object.entries(previous.scope).some(([key, field]) => field !== undefined && field !== value.scope![key as keyof JournalScope])) throw new FossaError("JOURNAL_CHANGED", "Saved transaction identity changed. Preserve the journal and recover before retrying.");
      const merged = { ...previous, ...Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) } as Pending;
      const proven = ["settled", "released"].includes(previous.stage);
      if (proven && (!['settled', 'released'].includes(value.stage) || BigInt(previous.charge ?? "0") > 0n || value.stage === "released" && previous.stage === "settled") || previous.settlementSlot !== undefined && (value.settlementSlot === undefined || previous.settlementSlot >= value.settlementSlot)) {
        merged.stage = previous.stage; merged.charge = previous.charge; merged.settlementSlot = previous.settlementSlot; merged.settledAt = previous.settledAt;
      }
      if (previous.cancelRequested) merged.cancelRequested = true;
      if (previous.cancelSent) merged.cancelSent = true;
      if (previous.responseCompleted) merged.responseCompleted = true;
      Object.assign(value, merged);
    }
    if (value.cancelRequested && !["settled", "released", "failed", "expired"].includes(value.stage)) value.stage = "uncertain";
    const state = JSON.stringify(value);
    if (saved?.state === state) return;
    this.db.query("INSERT INTO pending VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state").run(value.id, value.wallet, state, value.created);
  }
  async exclusive<T>(wallet: string, action: () => Promise<T>, signal?: AbortSignal) {
    const key = `${this.db.filename}:${wallet}`;
    const queue = walletQueues.get(key) ?? new BookingQueue();
    walletQueues.set(key, queue);
    try { return await queue.run(signal, () => this.lockWallet(wallet, action, signal)); }
    finally { if (queue.idle && walletQueues.get(key) === queue) walletQueues.delete(key); }
  }
  private async lockWallet<T>(wallet: string, action: () => Promise<T>, signal?: AbortSignal) {
    const owner = randomUUID(), deadline = Date.now() + 60_000;
    while (true) {
      signal?.throwIfAborted();
      const old = this.db.query("SELECT pid,expires FROM locks WHERE wallet=?").get(wallet) as { pid: number; expires: number } | null;
      if (old && old.expires < Date.now()) { let alive = true; try { process.kill(old.pid, 0); } catch { alive = false; } if (!alive) this.db.query("DELETE FROM locks WHERE wallet=? AND pid=?").run(wallet, old.pid); }
      if (this.db.query("INSERT OR IGNORE INTO locks VALUES(?,?,?,?)").run(wallet, owner, process.pid, Date.now() + 60_000).changes) break;
      if (Date.now() > deadline) throw new FossaError("WALLET_BUSY", "Another Fossa request is using this wallet. Wait for its booking to process.");
      await Bun.sleep(100);
    }
    const timer = setInterval(() => this.db.query("UPDATE locks SET expires=? WHERE wallet=? AND owner=?").run(Date.now() + 60_000, wallet, owner), 10_000);
    try { return await action(); } finally { clearInterval(timer); this.db.query("DELETE FROM locks WHERE wallet=? AND owner=?").run(wallet, owner); }
  }
  close() { this.lock(); this.db.close(); }
}

const shared = Symbol.for("fossa.opencode.local-wallet-store");
export function localStore() {
  const cache = globalThis as typeof globalThis & { [shared]?: Store };
  const store = cache[shared] ??= new Store();
  Object.setPrototypeOf(store, Store.prototype);
  store.migrateJournal();
  store.indexBookingQueries();
  store.db.exec("CREATE TABLE IF NOT EXISTS model_settings(wallet TEXT NOT NULL,model TEXT NOT NULL,settings TEXT NOT NULL,PRIMARY KEY(wallet,model)); CREATE INDEX IF NOT EXISTS pending_wallet_created ON pending(wallet,created)");
  return store;
}
