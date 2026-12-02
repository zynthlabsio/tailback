// Anchor: write a run digest hash into a Solana DEVNET memo transaction.
//
// Every published TailBack run is hashed (SHA-256 over the exact bytes of
// the published runs.json). The memo carries `tailback:<runId>:<sha256>` —
// anyone can open the transaction on a block explorer and check the hash
// against the published file, so published backtest numbers cannot be
// quietly edited after the fact.
//
// Confirmation is done by HTTP polling (getSignatureStatuses), not by
// websocket subscription: this build environment reaches RPC through an
// HTTP egress proxy that does not pass websocket traffic. Each attempt
// uses a fresh blockhash.
//
// Safety rails:
//   - Devnet only. The module refuses mainnet RPC URLs and any cluster
//     setting other than devnet.
//   - The keypair is read from a local file at runtime and never printed,
//     logged, or written anywhere else.
//   - Keypair path: SOLANA_ANCHOR_KEYPAIR_PATH when set and present;
//     otherwise the workspace default below.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";

const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const ROOT = new URL("../..", import.meta.url).pathname;
const DEFAULT_KEYPAIR = join(homedir(), "workspace/makefun/makefun-keypair.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveKeypairPath() {
  const envPath = process.env.SOLANA_ANCHOR_KEYPAIR_PATH;
  if (envPath) {
    const p = isAbsolute(envPath) ? envPath : join(ROOT, envPath);
    if (existsSync(p)) return p;
  }
  return DEFAULT_KEYPAIR;
}

function loadKeypair() {
  const path = resolveKeypairPath();
  const secret = JSON.parse(readFileSync(path, "utf8"));
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

async function confirmByPolling(connection, signature, lastValidBlockHeight) {
  for (let i = 0; i < 45; i++) {
    const { value } = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    });
    const status = value?.[0];
    if (status?.err) throw new Error(`Anchor tx failed on-chain: ${JSON.stringify(status.err)}`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
      return status.confirmationStatus;
    }
    const height = await connection.getBlockHeight("confirmed");
    if (height > lastValidBlockHeight) {
      const { value: v2 } = await connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });
      if (v2?.[0]?.confirmationStatus) return v2[0].confirmationStatus;
      throw new Error("Anchor tx expired before landing (block height exceeded).");
    }
    await sleep(2000);
  }
  throw new Error("Anchor confirmation timed out.");
}

export async function anchorDigest(runId, sha256) {
  const cluster = process.env.SOLANA_CLUSTER || "devnet";
  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
  if (cluster !== "devnet" || rpcUrl.includes("mainnet")) {
    throw new Error(`Anchor refused: devnet only (cluster=${cluster}).`);
  }

  const keypair = loadKeypair();
  const connection = new Connection(rpcUrl, "confirmed");
  const memo = `tailback:${runId}:${sha256}`;

  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({
        feePayer: keypair.publicKey,
        recentBlockhash: blockhash,
      }).add(
        new TransactionInstruction({
          programId: new PublicKey(MEMO_PROGRAM_ID),
          keys: [{ pubkey: keypair.publicKey, isSigner: true, isWritable: false }],
          data: Buffer.from(memo, "utf8"),
        }),
      );
      tx.sign(keypair);
      const signature = await connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
      });
      await confirmByPolling(connection, signature, lastValidBlockHeight);
      return {
        signature,
        memo,
        wallet: keypair.publicKey.toBase58(),
        cluster,
        explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}
