const { ethers } = require("hardhat");
const fs = require('fs');

async function main() {
  const [deployer, account1, account2] = await ethers.getSigners();
  const wallet = deployer; // Deployer holds the initial supply of 1M GOV
  
  const addrs = JSON.parse(fs.readFileSync('./backend/config/deployedAddresses.json'));
  const governorAddress = addrs.governorAddress;
  
  console.log(`Connecting to DAOGovernor at: ${governorAddress}`);
  const gov = await ethers.getContractAt("DAOGovernor", governorAddress);
  
  const balance = await gov.token().then(tAddr => ethers.getContractAt("GOVToken", tAddr)).then(token => token.balanceOf(wallet.address));
  console.log(`Proposer Wallet Address: ${wallet.address}`);
  console.log(`Proposer GOV Balance: ${ethers.formatEther(balance)} GOV`);
  
  const targets = ["0x0000000000000000000000000000000000000000"];
  const values = [0];
  const calldatas = ["0x"];
  const description = "Qmd0cdd0b623c19c1b812c452d370d2c52e77b83c0b" + Date.now().toString().slice(-4);
  
  console.log("\nSubmitting propose()...");
  try {
      const tx = await gov.connect(wallet).propose(targets, values, calldatas, description);
      const receipt = await tx.wait();
      console.log("✅ Proposal submitted successfully!");
      
      const event = receipt.logs
        .map(log => {
          try { return gov.interface.parseLog(log); } catch (e) { return null; }
        })
        .find(parsed => parsed && parsed.name === "ProposalCreated");
        
      if (event) {
        console.log(`Proposal ID: ${event.args.proposalId.toString()}`);
      }
  } catch (err) {
      console.log("❌ Propose failed:", err.message);
  }
}

main().catch(console.error);
