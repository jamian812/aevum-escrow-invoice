// Hardhat config — Aevum (QDay) testnet, chain 44005.
// Aevum runs the Shanghai EVM (no Cancun opcodes) and its tooling uses legacy
// (type-0) transactions, so the compiler targets Shanghai and the deploy/demo
// scripts send legacy transactions explicitly.
require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      evmVersion: "shanghai",
      optimizer: { enabled: true, runs: 200 },
    },
  },
  networks: {
    aevum: {
      url: "https://rpc-test.qday.info",
      chainId: 44005,
      // Accounts are provided by the scripts from the gitignored .keys/ file,
      // never from this config.
      accounts: [],
    },
  },
};
