// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title EscrowInvoice — buyer-protected invoice payments in tUSD8 on Aevum (QDay testnet, chain 44005)
/// @notice A merchant issues an invoice for an exact amount. The payer funds it into escrow
///         (directly, or gaslessly with an EIP-2612 permit relayed by anyone). The payer releases
///         the funds when the work is delivered; if the payer goes silent, the payee can claim
///         after the invoice's auto-release delay. The payee can refund the payer at any time
///         while the invoice is funded. Unpaid invoices can be cancelled or expire.
/// @dev    The amount is fixed by the merchant at creation time and the contract always pulls
///         exactly that amount — a payer can never "pay" an invoice with a dust amount, and an
///         invoice can never be funded twice.

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IERC20Permit {
    function permit(
        address owner,
        address spender,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

contract EscrowInvoice {
    enum Status {
        Open, // created, waiting for payment
        Funded, // paid into escrow, waiting for release / refund / auto-release
        Released, // funds sent to the payee
        Refunded, // funds returned to the payer
        Cancelled, // cancelled by the merchant before payment
        Expired // payment deadline passed while unpaid
    }

    struct Invoice {
        address merchant; // who created the invoice
        address payee; // who receives the funds on release
        address payer; // who funded it (zero until funded)
        uint256 amount; // exact tUSD8 amount (6 decimals), fixed at creation
        uint64 payBy; // last timestamp at which payment is accepted
        uint64 fundedAt; // when it was funded (0 until funded)
        uint32 autoReleaseDelay; // seconds after funding before the payee may claim alone
        Status status;
        string memo; // short human-readable reference, e.g. "INV-001 logo design"
    }

    IERC20 public immutable token;

    uint256 public invoiceCount;
    mapping(uint256 => Invoice) private _invoices;

    // Minimal reentrancy guard (all external fund-moving calls are guarded).
    uint256 private _locked = 1;
    modifier nonReentrant() {
        require(_locked == 1, "reentrant call");
        _locked = 2;
        _;
        _locked = 1;
    }

    event InvoiceCreated(
        uint256 indexed id,
        address indexed merchant,
        address indexed payee,
        uint256 amount,
        uint64 payBy,
        uint32 autoReleaseDelay,
        string memo
    );
    event InvoiceFunded(uint256 indexed id, address indexed payer, uint256 amount);
    event InvoiceReleased(uint256 indexed id, address indexed payee, uint256 amount, bool autoRelease);
    event InvoiceRefunded(uint256 indexed id, address indexed payer, uint256 amount);
    event InvoiceCancelled(uint256 indexed id);
    event InvoiceExpired(uint256 indexed id);

    constructor(address token_) {
        require(token_ != address(0), "token is zero address");
        token = IERC20(token_);
    }

    // ------------------------------------------------------------------ create

    /// @notice Create an invoice. Only the merchant sets the amount, so a payment
    ///         can never underpay an invoice.
    /// @param payee            Recipient of the funds when the invoice is released.
    /// @param amount           Exact amount in tUSD8 base units (6 decimals). Must be > 0.
    /// @param payBy            Unix timestamp after which payment is no longer accepted.
    /// @param autoReleaseDelay Seconds after funding after which the payee may claim
    ///                         without the payer's confirmation (payer-silence protection).
    /// @param memo             Short reference shown in the event log / UI.
    /// @return id              The new invoice id (starts at 1).
    function createInvoice(
        address payee,
        uint256 amount,
        uint64 payBy,
        uint32 autoReleaseDelay,
        string calldata memo
    ) external returns (uint256 id) {
        require(payee != address(0), "payee is zero address");
        require(amount > 0, "amount is zero");
        require(payBy > block.timestamp, "payBy is in the past");

        id = ++invoiceCount;
        _invoices[id] = Invoice({
            merchant: msg.sender,
            payee: payee,
            payer: address(0),
            amount: amount,
            payBy: payBy,
            fundedAt: 0,
            autoReleaseDelay: autoReleaseDelay,
            status: Status.Open,
            memo: memo
        });

        emit InvoiceCreated(id, msg.sender, payee, amount, payBy, autoReleaseDelay, memo);
    }

    // -------------------------------------------------------------------- pay

    /// @notice Fund an open invoice with a prior ERC-20 approval. Pulls exactly the
    ///         invoice amount from the caller into escrow.
    function pay(uint256 id) external nonReentrant {
        Invoice storage inv = _openInvoice(id);
        _pull(msg.sender, inv.amount);
        _markFunded(id, inv, msg.sender);
    }

    /// @notice Fund an open invoice using the payer's EIP-2612 permit signature.
    ///         Anyone (a relayer, an agent, the merchant) can submit this — the payer
    ///         only signs off-chain and needs no gas token and no prior approval.
    ///         tUSD8 supports permit natively (EIP-712 domain name "tUSD8", version "2").
    function payWithPermit(
        uint256 id,
        address payer,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        Invoice storage inv = _openInvoice(id);
        IERC20Permit(address(token)).permit(payer, address(this), inv.amount, deadline, v, r, s);
        _pull(payer, inv.amount);
        _markFunded(id, inv, payer);
    }

    // ----------------------------------------------------------------- settle

    /// @notice Payer confirms delivery: escrowed funds go to the payee.
    function confirmRelease(uint256 id) external nonReentrant {
        Invoice storage inv = _fundedInvoice(id);
        require(msg.sender == inv.payer, "only the payer can release");
        inv.status = Status.Released;
        _push(inv.payee, inv.amount);
        emit InvoiceReleased(id, inv.payee, inv.amount, false);
    }

    /// @notice Payee claims the funds after the payer stayed silent for the full
    ///         auto-release delay since funding.
    function claimAfterSilence(uint256 id) external nonReentrant {
        Invoice storage inv = _fundedInvoice(id);
        require(msg.sender == inv.payee, "only the payee can claim");
        require(
            block.timestamp >= uint256(inv.fundedAt) + inv.autoReleaseDelay,
            "auto-release time not reached"
        );
        inv.status = Status.Released;
        _push(inv.payee, inv.amount);
        emit InvoiceReleased(id, inv.payee, inv.amount, true);
    }

    /// @notice Payee (or the merchant who issued the invoice) returns the escrowed
    ///         funds to the payer — e.g. the work cannot be delivered.
    function refund(uint256 id) external nonReentrant {
        Invoice storage inv = _fundedInvoice(id);
        require(msg.sender == inv.payee || msg.sender == inv.merchant, "only payee or merchant");
        inv.status = Status.Refunded;
        _push(inv.payer, inv.amount);
        emit InvoiceRefunded(id, inv.payer, inv.amount);
    }

    // ------------------------------------------------------------------ close

    /// @notice Merchant cancels an invoice that has not been paid yet.
    function cancel(uint256 id) external {
        Invoice storage inv = _invoices[id];
        require(inv.status == Status.Open, "invoice is not open");
        require(msg.sender == inv.merchant, "only the merchant can cancel");
        inv.status = Status.Cancelled;
        emit InvoiceCancelled(id);
    }

    /// @notice Anyone can close an unpaid invoice whose payment deadline has passed.
    function expire(uint256 id) external {
        Invoice storage inv = _invoices[id];
        require(inv.status == Status.Open, "invoice is not open");
        require(block.timestamp > inv.payBy, "payment deadline not reached");
        inv.status = Status.Expired;
        emit InvoiceExpired(id);
    }

    // ------------------------------------------------------------------ views

    function getInvoice(uint256 id) external view returns (Invoice memory) {
        require(id >= 1 && id <= invoiceCount, "unknown invoice");
        return _invoices[id];
    }

    /// @notice Timestamp from which the payee may claim a funded invoice alone.
    function autoReleaseTime(uint256 id) external view returns (uint256) {
        Invoice storage inv = _invoices[id];
        require(inv.status == Status.Funded, "invoice is not funded");
        return uint256(inv.fundedAt) + inv.autoReleaseDelay;
    }

    // --------------------------------------------------------------- internal

    function _openInvoice(uint256 id) internal view returns (Invoice storage inv) {
        inv = _invoices[id];
        require(inv.status == Status.Open, "invoice is not open");
        require(block.timestamp <= inv.payBy, "payment deadline passed");
    }

    function _fundedInvoice(uint256 id) internal view returns (Invoice storage inv) {
        inv = _invoices[id];
        require(inv.status == Status.Funded, "invoice is not funded");
    }

    function _markFunded(uint256 id, Invoice storage inv, address payer) internal {
        inv.payer = payer;
        inv.fundedAt = uint64(block.timestamp);
        inv.status = Status.Funded;
        emit InvoiceFunded(id, payer, inv.amount);
    }

    function _pull(address from, uint256 amount) internal {
        require(token.transferFrom(from, address(this), amount), "transferFrom failed");
    }

    function _push(address to, uint256 amount) internal {
        require(token.transfer(to, amount), "transfer failed");
    }
}
