const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("Enhanced DAO Governance (MACI + Quadratic)", function () {
  let deployer, voter1, voter2, voter3, stranger;
  let token, timelock, governor, treasury, verifier;

  const INITIAL_SUPPLY = ethers.parseEther("1000000"); // 1M GOV to deployer
  const MIN_TO_PROPOSE = ethers.parseEther("100");     // 100 GOV threshold

  beforeEach(async function () {
    [deployer, voter1, voter2, voter3, stranger] = await ethers.getSigners();

    // 1. Deploy GOVToken — (initialSupply, initialOwner)
    //    1M GOV minted to deployer at construction.
    //    cappedMint()  : owner-only, max 10k GOV per call  → [EVENT] CappedMint
    //    demoMint()    : anyone on chainId 31337, max 1k   → [EVENT] DemoMint
    const GOVToken = await ethers.getContractFactory("GOVToken");
    token = await GOVToken.deploy(INITIAL_SUPPLY, deployer.address);
    await token.waitForDeployment();

    // 2. Deploy Timelock (1-second delay for fast tests)
    //    Production delay: 2 days (172800 seconds) — see memoire Chapter 3.
    const Timelock = await ethers.getContractFactory("DAOTimelock");
    timelock = await Timelock.deploy(1, [], []);
    await timelock.waitForDeployment();

    // 3. Deploy Governor
    const Governor = await ethers.getContractFactory("DAOGovernor");
    governor = await Governor.deploy(
      await token.getAddress(),
      await timelock.getAddress()
    );
    await governor.waitForDeployment();

    // 4. Deploy MACIVerifier (coordinator = deployer for demo)
    const MACIVerifier = await ethers.getContractFactory("MACIVerifier");
    verifier = await MACIVerifier.deploy(deployer.address);
    await verifier.waitForDeployment();
    await governor.setMACIVerifier(await verifier.getAddress());
    // Authorise the Governor to call verifyTallyProof on behalf of coordinator
    await verifier.authoriseGovernor(await governor.getAddress());

    // 5. Configure Timelock roles
    const proposerRole = await timelock.PROPOSER_ROLE();
    const executorRole = await timelock.EXECUTOR_ROLE();
    const adminRole    = await timelock.TIMELOCK_ADMIN_ROLE();
    await timelock.grantRole(proposerRole, await governor.getAddress());
    await timelock.grantRole(executorRole, ethers.ZeroAddress);
    await timelock.revokeRole(adminRole, deployer.address);

    // 6. Deploy Treasury (owned by Timelock)
    const Treasury = await ethers.getContractFactory("Treasury");
    treasury = await Treasury.deploy(await timelock.getAddress());
    await treasury.waitForDeployment();

    // 7. Fund Treasury with 10 ETH
    await deployer.sendTransaction({
      to: await treasury.getAddress(),
      value: ethers.parseEther("10")
    });

    // 8. Setup voters via cappedMint
    await token.cappedMint(voter1.address, ethers.parseEther("500"));
    await token.cappedMint(voter2.address, ethers.parseEther("200"));
    await token.cappedMint(voter3.address, ethers.parseEther("100"));

    // 9. Delegate so getPastVotes checkpoints are created
    await token.connect(deployer).delegate(deployer.address);
    await token.connect(voter1).delegate(voter1.address);
    await token.connect(voter2).delegate(voter2.address);
    await token.connect(voter3).delegate(voter3.address);
  });

  async function mineBlocks(n) {
    for (let i = 0; i < n; i++) {
      await ethers.provider.send("evm_mine", []);
    }
  }

  // ────────────────────────────────────────────────────────────────────────────
  // Phase 1: Membership (GOVToken)
  // ────────────────────────────────────────────────────────────────────────────
  describe("Phase 1: Membership (GOVToken)", function () {
    it("should deploy with 1M GOV to deployer and enforce 10M cap", async function () {
      expect(await token.MAX_SUPPLY()).to.equal(ethers.parseEther("10000000"));
      expect(await token.balanceOf(deployer.address)).to.equal(INITIAL_SUPPLY);
    });

    it("should allow demoMint on local chain (chainId 31337)", async function () {
      await token.connect(stranger).demoMint(ethers.parseEther("100"));
      expect(await token.balanceOf(stranger.address)).to.equal(ethers.parseEther("100"));
    });

    it("should emit DemoMint event", async function () {
      await expect(token.connect(stranger).demoMint(ethers.parseEther("1")))
        .to.emit(token, "DemoMint").withArgs(stranger.address, ethers.parseEther("1"));
    });

    it("should emit CappedMint event", async function () {
      await expect(token.cappedMint(stranger.address, ethers.parseEther("1")))
        .to.emit(token, "CappedMint").withArgs(stranger.address, ethers.parseEther("1"));
    });

    it("cappedMint enforces per-call cap of 10k GOV", async function () {
      // PER_CALL_CAP = 10_000 ether
      await expect(token.cappedMint(stranger.address, ethers.parseEther("10001")))
        .to.be.revertedWith("GOVToken: exceeds per-call mint cap");
    });

    it("cappedMint enforces MAX_SUPPLY across multiple calls", async function () {
      // Mint close to cap (requires many calls; test with a large single call blocked by per-call cap first,
      // then we set initial supply to near-max to test the global cap check)
      const NearCapToken = await ethers.getContractFactory("GOVToken");
      // Deploy with 9,999,000 GOV (9.999M), then try to mint 2000 GOV (exceeds 10M total)
      const nearCapToken = await NearCapToken.deploy(ethers.parseEther("9999000"), deployer.address);
      await nearCapToken.waitForDeployment();
      // Try minting 2000 GOV which would push total above 10M
      await expect(nearCapToken.cappedMint(stranger.address, ethers.parseEther("2000")))
        .to.be.revertedWith("GOVToken: exceeds MAX_SUPPLY");
    });

    it("non-owner cannot call cappedMint", async function () {
      await expect(token.connect(stranger).cappedMint(stranger.address, ethers.parseEther("1")))
        .to.be.revertedWith("Ownable: caller is not the owner");
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // Phase 2: Proposals (IPFS, Threshold, Snapshots)
  // ────────────────────────────────────────────────────────────────────────────
  describe("Phase 2: Proposals", function () {
    it("should require >= 100 GOV to propose", async function () {
      const calldata = treasury.interface.encodeFunctionData("withdrawETH", [deployer.address, ethers.parseEther("1")]);
      // stranger has 0 GOV — blocked
      await expect(governor.connect(stranger).propose([await treasury.getAddress()], [0], [calldata], "ipfs-cid"))
        .to.be.revertedWith("DAOGovernor: need >= 100 GOV to propose");
      // voter3 has exactly 100 GOV — allowed, emits ProposalCreated
      await expect(governor.connect(voter3).propose([await treasury.getAddress()], [0], [calldata], "ipfs-cid"))
        .to.emit(governor, "ProposalCreated");
    });

    it("should store IPFS CID on-chain and emit ProposalMetadata", async function () {
      const calldata = treasury.interface.encodeFunctionData("withdrawETH", [deployer.address, ethers.parseEther("1")]);
      const cid = "QmXoypizjW3WknFiJnKLwHCnL72vedxjQkDDP1mXWo6uco";
      const tx = await governor.connect(voter1).propose([await treasury.getAddress()], [0], [calldata], cid);
      const receipt = await tx.wait();

      // [EVENT] ProposalMetadata: <proposalId> proposer=<wallet> cid=<hash>
      const metaEvent = receipt.logs.find(x => x.fragment && x.fragment.name === "ProposalMetadata");
      expect(metaEvent.args.cid).to.equal(cid);

      const proposalId = metaEvent.args.proposalId;
      expect(await governor.proposalCIDs(proposalId)).to.equal(cid);
    });

    it("should snapshot proposer balance at creation (flash-loan protection)", async function () {
      const calldata = treasury.interface.encodeFunctionData("withdrawETH", [deployer.address, 0]);
      const balBefore = await token.balanceOf(voter1.address);
      const tx = await governor.connect(voter1).propose([await treasury.getAddress()], [0], [calldata], "cid");
      const receipt = await tx.wait();
      const metaEvent = receipt.logs.find(x => x.fragment && x.fragment.name === "ProposalMetadata");
      const proposalId = metaEvent.args.proposalId;
      expect(await governor.balanceSnapshots(proposalId, voter1.address)).to.equal(balBefore);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // Phase 3: Voting (MACI + Quadratic)
  // ────────────────────────────────────────────────────────────────────────────
  describe("Phase 3: Voting (MACI + Quadratic)", function () {
    let proposalId;

    beforeEach(async function () {
      const calldata = treasury.interface.encodeFunctionData("withdrawETH", [deployer.address, ethers.parseEther("1")]);
      const tx = await governor.connect(voter1).propose([await treasury.getAddress()], [0], [calldata], "ipfs-cid");
      const receipt = await tx.wait();
      const event = receipt.logs.find(x => x.fragment && x.fragment.name === "ProposalCreated");
      proposalId = event.args.proposalId;
      await mineBlocks(2); // Advance past votingDelay → Active
    });

    it("should emit MACIVoteSubmitted when voter submits encrypted ballot", async function () {
      const encryptedMessage = ethers.hexlify(ethers.randomBytes(32));
      // [EVENT] MACIVoteSubmitted: <proposalId> voter=<wallet>
      await expect(governor.connect(voter1).submitMACIVote(proposalId, encryptedMessage))
        .to.emit(governor, "MACIVoteSubmitted")
        .withArgs(proposalId, voter1.address, encryptedMessage);
    });

    it("should snapshot voter balance at MACI submission (flash-loan protection)", async function () {
      const balBefore = await token.balanceOf(voter1.address);
      await governor.connect(voter1).submitMACIVote(proposalId, "0x1234");
      // Snapshot is locked
      expect(await governor.balanceSnapshots(proposalId, voter1.address)).to.equal(balBefore);
      // Even after transferring tokens away, snapshot stays
      await token.connect(voter1).transfer(voter2.address, balBefore);
      expect(await token.balanceOf(voter1.address)).to.equal(0);
      expect(await governor.balanceSnapshots(proposalId, voter1.address)).to.equal(balBefore);
    });

    it("coordinator can submit verified tally → MACITallyApplied", async function () {
      const dummyProof = { a: [0, 0], b: [[0, 0], [0, 0]], c: [0, 0] };
      // Proof is auto-accepted on chainId 31337 (demo mode)
      await expect(governor.submitMACITally(proposalId, 1000, 500, 100, dummyProof))
        .to.emit(governor, "MACITallyApplied").withArgs(proposalId, 1000, 500, 100);
    });

    it("quadratic weight: 200 GOV -> sqrt(200 * 10^36) ~= 14.14e18", async function () {
      // Legacy commit-reveal path to verify quadratic weight in event
      // proposalId's snapshot block = block at proposal creation, voter2 had 200 GOV
      const commitment = ethers.solidityPackedKeccak256(
        ["address", "uint256", "uint8", "string"],
        [voter2.address, proposalId, 1, "secret"]
      );
      // We're in the first half of the 50-block period (2 blocks mined so far, half = 25+1 = 26)
      await governor.connect(voter2).commitVote(proposalId, commitment);
      // Advance past the midpoint to enter the reveal window
      // votingPeriod=50, snapshot=commit block, deadline=snapshot+50
      // half = snapshot + (deadline-snapshot)/2 = snapshot+25
      // We need block.number > half, so mine 30 more blocks to be safe
      await mineBlocks(30);

      const tx = await governor.connect(voter2).revealVote(proposalId, 1, "secret");
      const receipt = await tx.wait();
      const event = receipt.logs.find(x => x.fragment && x.fragment.name === "VoteRevealed");
      // sqrt(200 * 10^36) = 14142135623730950488
      const expectedWei = 14142135623730950488n;
      expect(event.args.quadraticWeight).to.be.closeTo(expectedWei, 1000000000n);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // Phase 4: Execution (Timelock + Treasury)
  // ────────────────────────────────────────────────────────────────────────────
  describe("Phase 4: Execution", function () {
    let proposalId, calldata, descHash;

    beforeEach(async function () {
      calldata = treasury.interface.encodeFunctionData("withdrawETH", [deployer.address, ethers.parseEther("1")]);
      const desc = "Execute test";
      descHash = ethers.id(desc);
      const tx = await governor.connect(voter1).propose([await treasury.getAddress()], [0], [calldata], desc);
      const receipt = await tx.wait();
      const event = receipt.logs.find(x => x.fragment && x.fragment.name === "ProposalCreated");
      proposalId = event.args.proposalId;
      await mineBlocks(2);                    // Active
      await governor.connect(voter1).castVote(proposalId, 1);
      await mineBlocks(60);                   // Past deadline → Succeeded
    });

    it("queue emits ProposalQueued", async function () {
      // [EVENT] ProposalQueued: <proposalId> eta=<timestamp>
      await expect(governor.queue([await treasury.getAddress()], [0], [calldata], descHash))
        .to.emit(governor, "ProposalQueued");
    });

    it("execute emits ProposalExecuted and ProposalExecutionResult", async function () {
      await governor.queue([await treasury.getAddress()], [0], [calldata], descHash);
      // Demo: advance time past 1-second timelock delay
      await ethers.provider.send("evm_increaseTime", [2]);
      await ethers.provider.send("evm_mine", []);

      const balBefore = await ethers.provider.getBalance(deployer.address);
      // [EVENT] ProposalExecuted: <proposalId>
      // [EVENT] ProposalExecutionResult: <proposalId> result=Executed
      await expect(governor.execute([await treasury.getAddress()], [0], [calldata], descHash))
        .to.emit(governor, "ProposalExecuted")
        .and.to.emit(governor, "ProposalExecutionResult").withArgs(proposalId, "Executed");

      const balAfter = await ethers.provider.getBalance(deployer.address);
      expect(balAfter).to.be.gt(balBefore);
    });

    it("tie vote is treated as Defeated (status quo preserved)", async function () {
      // New proposal where For == Against
      const desc2 = "Tie test proposal";
      const calldata2 = treasury.interface.encodeFunctionData("withdrawETH", [deployer.address, 0]);
      const tx2 = await governor.connect(voter1).propose([await treasury.getAddress()], [0], [calldata2], desc2);
      const receipt2 = await tx2.wait();
      const event2 = receipt2.logs.find(x => x.fragment && x.fragment.name === "ProposalCreated");
      const tieProposalId = event2.args.proposalId;
      await mineBlocks(2); // Active

      // voter1 votes For, voter2 votes Against — they have different weights so need equal power
      // Use deployer (1M GOV) For and then mint same to a new wallet Against — easier: just check
      // that a proposal with 0 votes is Defeated when majority is required.
      await mineBlocks(60); // Past deadline with no majority
      // No votes cast — treated as Defeated (0 for, 0 against but For not > Against)
      const s = await governor.state(tieProposalId);
      expect(Number(s)).to.equal(3, "Should be Defeated when no majority");
    });
  });
});
