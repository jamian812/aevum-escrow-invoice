// Deploy EscrowInvoice to the Aevum testnet (chain 44005).
//
// Usage:
//   npx hardhat run scripts/deploy.js --network aevum
//
// Reads the deployer key from the gitignored .keys/testnet-keys.env
// (DEPLOYER_PRIVATE_KEY). Sends a legacy (type-0) transaction, matching how
// QDay's own tooling and faucet operate. Prints the contract address and the
// deploy transaction hash, and writes them to deployments/aevum.json.
const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483"; // Aevum testnet, 6 decimals

function loadKey(name) {
  const envPath = path.join(__dirname, "..", ".keys", "testnet-keys.env");
  const text = fs.readFileSync(envPath, "utf8");
  const line = text.split("\n").find((l) => l.startsWith(name + "="));
  if (!line) throw new Error(`${name} not found in .keys/testnet-keys.env`);
  return line.slice(name.length + 1).trim();
}

async function main() {
  const provider = new ethers.JsonRpcProvider("https://rpc-test.qday.info");
  const deployer = new ethers.Wallet(loadKey("DEPLOYER_PRIVATE_KEY"), provider);

  const network = await provider.getNetwork();
  if (network.chainId !== 44005n) throw new Error(`wrong chain: ${network.chainId}`);
  const balance = await provider.getBalance(deployer.address);
  console.log("deployer:", deployer.address);
  console.log("tQDAY balance:", ethers.formatEther(balance));
  if (balance === 0n) {
    throw new Error(
      "deployer has no tQDAY — fund it first (QDay Discord /faucet gives 1 tQDAY + 5 tUSD8)"
    );
  }

  const artifact = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "artifacts", "contracts", "EscrowInvoice.sol", "EscrowInvoice.json"),
      "utf8"
    )
  );
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, deployer);
  const gasPrice = (await provider.getFeeData()).gasPrice ?? 1_000_000_000n;
  const contract = await factory.deploy(TUSD8, { type: 0, gasPrice });
  const deployTx = contract.deploymentTransaction();
  await contract.waitForDeployment();

  const address = await contract.getAddress();
  console.log("EscrowInvoice deployed:", address);
  console.log("deploy tx:", deployTx.hash);
  console.log("explorer:", `https://explorer-test.qday.info/address/${address}`);

  const out = {
    network: "QDay Aevum Testnet",
    chainId: 44005,
    escrowInvoice: address,
    deployTx: deployTx.hash,
    deployer: deployer.address,
    token: TUSD8,
    block: await provider.getBlockNumber(),
  };
  fs.mkdirSync(path.join(__dirname, "..", "deployments"), { recursive: true });
  fs.writeFileSync(
    path.join(__dirname, "..", "deployments", "aevum.json"),
    JSON.stringify(out, null, 2)
  );
  console.log("wrote deployments/aevum.json");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
