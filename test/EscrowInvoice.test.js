const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const AMOUNT = 2_000_000n; // 2.00 tUSD8 (6 decimals)

describe("EscrowInvoice", function () {
  let token, escrow, merchant, payer, payee, relayer, stranger;

  async function deployAll() {
    [merchant, payer, payee, relayer, stranger] = await ethers.getSigners();
    const Mock = await ethers.getContractFactory("MockUSD8");
    token = await Mock.deploy();
    const Escrow = await ethers.getContractFactory("EscrowInvoice");
    escrow = await Escrow.deploy(await token.getAddress());
    await token.mint(payer.address, 10_000_000n); // 10 tUSD8 for the payer
  }

  async function createDefault(delay = 3600) {
    const payBy = (await time.latest()) + 7 * 24 * 3600;
    const tx = await escrow
      .connect(merchant)
      .createInvoice(payee.address, AMOUNT, payBy, delay, "INV-001 logo design");
    await tx.wait();
    return 1n;
  }

  beforeEach(deployAll);

  it("creates an invoice with the merchant-fixed amount and terms", async function () {
    const id = await createDefault();
    const inv = await escrow.getInvoice(id);
    expect(inv.merchant).to.equal(merchant.address);
    expect(inv.payee).to.equal(payee.address);
    expect(inv.amount).to.equal(AMOUNT);
    expect(inv.status).to.equal(0); // Open
    expect(inv.memo).to.equal("INV-001 logo design");
  });

  it("rejects zero amount and past deadlines", async function () {
    const now = await time.latest();
    await expect(
      escrow.connect(merchant).createInvoice(payee.address, 0, now + 100, 0, "x")
    ).to.be.revertedWith("amount is zero");
    await expect(
      escrow.connect(merchant).createInvoice(payee.address, AMOUNT, now - 1, 0, "x")
    ).to.be.revertedWith("payBy is in the past");
  });

  it("funds an invoice via approve + pay, escrowing exactly the invoice amount", async function () {
    const id = await createDefault();
    await token.connect(payer).approve(await escrow.getAddress(), AMOUNT);
    await expect(escrow.connect(payer).pay(id))
      .to.emit(escrow, "InvoiceFunded")
      .withArgs(id, payer.address, AMOUNT);
    expect(await token.balanceOf(await escrow.getAddress())).to.equal(AMOUNT);
    const inv = await escrow.getInvoice(id);
    expect(inv.status).to.equal(1); // Funded
    expect(inv.payer).to.equal(payer.address);
  });

  it("cannot be funded twice or after the payment deadline", async function () {
    const id = await createDefault();
    await token.connect(payer).approve(await escrow.getAddress(), AMOUNT * 2n);
    await escrow.connect(payer).pay(id);
    await expect(escrow.connect(payer).pay(id)).to.be.revertedWith("invoice is not open");

    const id2 = 2n;
    const payBy = (await time.latest()) + 60;
    await escrow.connect(merchant).createInvoice(payee.address, AMOUNT, payBy, 0, "INV-002");
    await time.increase(120);
    await expect(escrow.connect(payer).pay(id2)).to.be.revertedWith("payment deadline passed");
  });

  it("funds gaslessly: a relayer submits payWithPermit with the payer's signature", async function () {
    const id = await createDefault();
    const tokenAddr = await token.getAddress();
    const deadline = (await time.latest()) + 3600;
    const nonce = await token.nonces(payer.address);
    const domain = {
      name: "tUSD8",
      version: "2",
      chainId: (await ethers.provider.getNetwork()).chainId,
      verifyingContract: tokenAddr,
    };
    const types = {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    };
    const value = {
      owner: payer.address,
      spender: await escrow.getAddress(),
      value: AMOUNT,
      nonce,
      deadline,
    };
    const sig = ethers.Signature.from(await payer.signTypedData(domain, types, value));
    // The payer never sent a transaction and never approved anything on-chain.
    await escrow
      .connect(relayer)
      .payWithPermit(id, payer.address, deadline, sig.v, sig.r, sig.s);
    expect(await token.balanceOf(await escrow.getAddress())).to.equal(AMOUNT);
    expect((await escrow.getInvoice(id)).status).to.equal(1); // Funded
  });

  it("releases escrowed funds to the payee on payer confirmation", async function () {
    const id = await createDefault();
    await token.connect(payer).approve(await escrow.getAddress(), AMOUNT);
    await escrow.connect(payer).pay(id);
    await expect(escrow.connect(stranger).confirmRelease(id)).to.be.revertedWith(
      "only the payer can release"
    );
    const before = await token.balanceOf(payee.address);
    await expect(escrow.connect(payer).confirmRelease(id))
      .to.emit(escrow, "InvoiceReleased")
      .withArgs(id, payee.address, AMOUNT, false);
    expect(await token.balanceOf(payee.address)).to.equal(before + AMOUNT);
    expect((await escrow.getInvoice(id)).status).to.equal(2); // Released
  });

  it("lets the payee claim after the payer goes silent for the auto-release delay", async function () {
    const id = await createDefault(3600);
    await token.connect(payer).approve(await escrow.getAddress(), AMOUNT);
    await escrow.connect(payer).pay(id);
    await expect(escrow.connect(payee).claimAfterSilence(id)).to.be.revertedWith(
      "auto-release time not reached"
    );
    await time.increase(3601);
    await escrow.connect(payee).claimAfterSilence(id);
    expect((await escrow.getInvoice(id)).status).to.equal(2); // Released
    expect(await token.balanceOf(payee.address)).to.equal(AMOUNT);
  });

  it("lets the payee refund the payer while funded", async function () {
    const id = await createDefault();
    await token.connect(payer).approve(await escrow.getAddress(), AMOUNT);
    await escrow.connect(payer).pay(id);
    const before = await token.balanceOf(payer.address);
    await escrow.connect(payee).refund(id);
    expect(await token.balanceOf(payer.address)).to.equal(before + AMOUNT);
    expect((await escrow.getInvoice(id)).status).to.equal(3); // Refunded
  });

  it("supports merchant cancel before payment and expiry after the deadline", async function () {
    const id = await createDefault();
    await expect(escrow.connect(stranger).cancel(id)).to.be.revertedWith(
      "only the merchant can cancel"
    );
    await escrow.connect(merchant).cancel(id);
    expect((await escrow.getInvoice(id)).status).to.equal(4); // Cancelled
    await expect(escrow.connect(payer).pay(id)).to.be.revertedWith("invoice is not open");

    const payBy = (await time.latest()) + 60;
    await escrow.connect(merchant).createInvoice(payee.address, AMOUNT, payBy, 0, "INV-003");
    await time.increase(120);
    await escrow.connect(stranger).expire(2n);
    expect((await escrow.getInvoice(2n)).status).to.equal(5); // Expired
  });
});
