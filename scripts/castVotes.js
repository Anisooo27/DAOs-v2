const { ethers } = require("hardhat");
const fs = require('fs');

async function main() {
  const [deployer, account1, account2] = await ethers.getSigners();
  
  const addrs = JSON.parse(fs.readFileSync('./backend/config/deployedAddresses.json'));
  const governorAddress = addrs.governorAddress;
  
  console.log(`Connecting to DAOGovernor at: ${governorAddress}`);
  const gov = await ethers.getContractAt("DAOGovernor", governorAddress);
  const tokenAddress = await gov.token();
  const token = await ethers.getContractAt("GOVToken", tokenAddress);
  
  // 1. Mint GOV tokens to account1 and account2 if they don't have balance
  for (const acc of [account1, account2]) {
    const balance = await token.balanceOf(acc.address);
    if (balance === 0n) {
      console.log(`Minting 1000 GOV to ${acc.address}...`);
      const mintTx = await token.connect(acc).faucetMint(ethers.parseEther("1000"));
      await mintTx.wait();
    } else {
      console.log(`${acc.address} already has ${ethers.formatEther(balance)} GOV.`);
    }
  }
  
  // 2. Create proposal
  console.log("\nDeployer submitting propose()...");
  const targets = ["0x0000000000000000000000000000000000000000"];
  const values = [0];
  const calldatas = ["0x"];
  const description = "Qmd0cdd0b623c19c1b812c452d370d2c52e77b83c0b" + Date.now().toString().slice(-4);
  
  const tx = await gov.connect(deployer).propose(targets, values, calldatas, description);
  const receipt = await tx.wait();
  
  const event = receipt.logs
    .map(log => {
      try { return gov.interface.parseLog(log); } catch (e) { return null; }
    })
    .find(parsed => parsed && parsed.name === "ProposalCreated");
    
  if (!event) {
    throw new Error("ProposalCreated event not found in transaction receipt");
  }
  
  const proposalId = event.args.proposalId;
  const proposalIdStr = proposalId.toString();
  console.log(`✅ Proposal created! ID: ${proposalIdStr}`);
  
  // 3. Mine 2 blocks to transition state from Pending to Active
  console.log("Mining 2 blocks...");
  await ethers.provider.send("evm_mine", []);
  await ethers.provider.send("evm_mine", []);
  
  const state = await gov.state(proposalId);
  console.log(`Proposal state: ${state} (Expected 1 for Active)`);
  if (state !== 1n) {
    throw new Error("Proposal is not active!");
  }
  
  // 4. Commit votes
  const votes = [
    { signer: account1, support: 1, secret: "secret123" }, // For
    { signer: account2, support: 0, secret: "secret456" }  // Against
  ];
  
  for (const vote of votes) {
    console.log(`\nCommitting vote for ${vote.signer.address}...`);
    
    // abi.encodePacked(voter, proposalId, support, secret)
    const commitment = ethers.solidityPackedKeccak256(
      ["address", "uint256", "uint8", "string"],
      [vote.signer.address, proposalId, vote.support, vote.secret]
    );
    
    const commitTx = await gov.connect(vote.signer).commitVote(proposalId, commitment);
    await commitTx.wait();
    console.log(`✅ Vote committed successfully!`);
  }
  
  // 5. Reveal votes
  for (const vote of votes) {
    console.log(`\nRevealing vote for ${vote.signer.address}...`);
    const revealTx = await gov.connect(vote.signer).revealVote(proposalId, vote.support, vote.secret);
    await revealTx.wait();
    console.log(`✅ Vote revealed successfully!`);
  }
  
  console.log("\nAll actions completed successfully.");
}

main().catch(console.error);
