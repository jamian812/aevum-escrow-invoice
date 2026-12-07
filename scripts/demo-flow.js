// End-to-end demo of EscrowInvoice on the Aevum testnet.
//
// Cast:
//   merchant (deployer key) — issues the invoices, is the payee, relays the
//                             gasless payments, and seeds the payer.
//   payer    (fresh key)    — holds tUSD8 only. Both of its payments are signed
//                             EIP-2612 permits submitted by the merchant, so the
//                             payer needs no approval transaction. It receives a
//                             small tQDAY transfer so it can confirm release
//                             with its own transaction in Flow A.
//
// Flow A (happy path):  create invoice -> permit pay (relayed) -> payer confirms release.
// Flow B (refund path): create invoice -> permit pay (relayed) -> payee refunds the payer.
//
// Usage:
//   npx hardhat run scripts/demo-flow.js --network aevum
// Requires deployments/aevum.json (run scripts/deploy.js first) and the
// merchant holding at least ~2.5 tUSD8 (the Discord faucet gives 5).
const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
const EXPLORER = "https://explorer-test.qday.info";
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function nonces(address) view returns (uint256)",
];
const ESCROW_ABI = [
  "function createInvoice(address,uint256,uint64,uint32,string) returns (uint256)",
  "function payWithPermit(uint256,address,uint256,uint8,bytes32,bytes32)",
  "function confirmRelease(uint256)",
  "function refund(uint256)",
  "function getInvoice(uint256) view returns (tuple(address merchant,address payee,address payer,uint256 amount,uint64 payBy,uint64 fundedAt,uint32 autoReleaseDelay,uint8 status,string memo))",
  "event InvoiceCreated(uint256 indexed id,address indexed merchant,address indexed payee,uint256 amount,uint64 payBy,uint32 autoReleaseDelay,string memo)",
];

function loadKey(name) {
  const envPath = path.join(__dirname, "..", ".keys", "testnet-keys.env");
  const text = fs.readFileSync(envPath, "utf8");
  const line = text.split("\n").find((l) => l.startsWith(name + "="));
  if (!line) throw new Error(`${name} not found in .keys/testnet-keys.env`);
  return line.slice(name.length + 1).trim();
}

const usd = (n) => ethers.parseUnits(n, 6);
const fmt = (v) => ethers.formatUnits(v, 6);
const STATUS = ["Open", "Funded", "Released", "Refunded", "Cancelled", "Expired"];

async function send(txPromise, label) {
  const tx = await txPromise;
  await tx.wait();
  console.log(`${label}\n  tx: ${tx.hash}\n  ${EXPLORER}/tx/${tx.hash}`);
  return tx;
}

function createdId(escrow, receipt) {
  for (const log of receipt.logs) {
    try {
      const parsed = escrow.interface.parseLog(log);
      if (parsed && parsed.name === "InvoiceCreated") return parsed.args.id;
    } catch {
      /* not our event */
    }
  }
  throw new Error("InvoiceCreated event not found");
}

async function permitPay({ escrow, token, payer, escrowAddress, id, amount, legacy }) {
  const deadline = Math.floor(Date.now() / 1000) + 3600;
  const nonce = await token.nonces(payer.address);
  const domain = { name: "tUSD8", version: "2", chainId: 44005n, verifyingContract: TUSD8 };
  const types = {
    Permit: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  };
  const value = { owner: payer.address, spender: escrowAddress, value: amount, nonce, deadline };
  const sig = ethers.Signature.from(await payer.signTypedData(domain, types, value));
  return send(
    escrow.payWithPermit(id, payer.address, deadline, sig.v, sig.r, sig.s, legacy),
    `invoice ${id}: funded by permit, relayed by merchant`
  );
}

async function main() {
  const provider = new ethers.JsonRpcProvider("https://rpc-test.qday.info");
  const merchant = new ethers.Wallet(loadKey("DEPLOYER_PRIVATE_KEY"), provider);
  const payer = new ethers.Wallet(loadKey("PAYER_PRIVATE_KEY"), provider);
  const deployment = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "deployments", "aevum.json"), "utf8")
  );
  const escrowAddress = deployment.escrowInvoice;
  const token = new ethers.Contract(TUSD8, ERC20_ABI, merchant);
  const escrow = new ethers.Contract(escrowAddress, ESCROW_ABI, merchant);
  const escrowByPayer = escrow.connect(payer);
  const gasPrice = (await provider.getFeeData()).gasPrice ?? 1_000_000_000n;
  const legacy = { type: 0, gasPrice };

  console.log("escrow:  ", escrowAddress, `(${EXPLORER}/address/${escrowAddress})`);
  console.log("merchant:", merchant.address, "| tUSD8:", fmt(await token.balanceOf(merchant.address)));
  console.log("payer:   ", payer.address, "| tUSD8:", fmt(await token.balanceOf(payer.address)));

  // Seed the payer: 2.50 tUSD8 for the two invoices + a little tQDAY for its
  // own confirmRelease transaction in Flow A.
  if ((await token.balanceOf(payer.address)) < usd("2.0")) {
    await send(token.transfer(payer.address, usd("2.5"), legacy), "seed payer with 2.5 tUSD8");
  }
  if ((await provider.getBalance(payer.address)) === 0n) {
    const tx = await merchant.sendTransaction({
      to: payer.address,
      value: ethers.parseEther("0.02"),
      ...legacy,
    });
    await tx.wait();
    console.log(`seed payer with 0.02 tQDAY\n  tx: ${tx.hash}\n  ${EXPLORER}/tx/${tx.hash}`);
  }

  const payBy = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;

  // ---------------- Flow A: permit pay + payer-confirmed release ----------------
  const txA = await send(
    escrow.createInvoice(merchant.address, usd("1.25"), payBy, 3600, "INV-DEMO-A design milestone", legacy),
    "invoice A: created (1.25 tUSD8)"
  );
  const idA = createdId(escrow, await provider.getTransactionReceipt(txA.hash));
  await permitPay({ escrow, token, payer, escrowAddress, id: idA, amount: usd("1.25"), legacy });
  await send(escrowByPayer.confirmRelease(idA, legacy), `invoice ${idA}: payer confirmed release`);
  console.log(`invoice ${idA} status:`, STATUS[Number((await escrow.getInvoice(idA)).status)]);

  // ---------------- Flow B: permit pay + payee refund ----------------
  const txB = await send(
    escrow.createInvoice(merchant.address, usd("0.75"), payBy, 3600, "INV-DEMO-B cancelled order", legacy),
    "invoice B: created (0.75 tUSD8)"
  );
  const idB = createdId(escrow, await provider.getTransactionReceipt(txB.hash));
  await permitPay({ escrow, token, payer, escrowAddress, id: idB, amount: usd("0.75"), legacy });
  await send(escrow.refund(idB, legacy), `invoice ${idB}: payee refunded the payer`);
  console.log(`invoice ${idB} status:`, STATUS[Number((await escrow.getInvoice(idB)).status)]);

  console.log("--- final balances (tUSD8) ---");
  console.log("merchant:", fmt(await token.balanceOf(merchant.address)));
  console.log("payer:   ", fmt(await token.balanceOf(payer.address)));
  console.log("escrow:  ", fmt(await token.balanceOf(escrowAddress)));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
