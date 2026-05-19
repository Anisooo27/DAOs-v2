const { ethers } = require("hardhat");
const fs = require('fs');

async function main() {
  const addrs = JSON.parse(fs.readFileSync('./backend/config/deployedAddresses.json'));
  const governorAddress = addrs.governorAddress;
  
  const GOV_ABI = [
    'event ProposalCreated(uint256 proposalId, address proposer, address[] targets, uint256[] values, string[] signatures, bytes[] calldatas, uint256 startBlock, uint256 endBlock, string description)'
  ];
  
  const gov = await ethers.getContractAt(GOV_ABI, governorAddress);
  const filter = gov.filters.ProposalCreated();
  console.log("Filter:", filter);
  
  const provider = ethers.provider;
  const logs = await provider.getLogs({ ...filter, fromBlock: 0 });
  console.log("Found logs count:", logs.length);
  
  for (const log of logs) {
    try {
      const parsed = gov.interface.parseLog(log);
      if (parsed) {
        console.log("Parsed proposal ID:", parsed.args.proposalId.toString());
        console.log("Proposer:", parsed.args.proposer);
        console.log("Description (IPFS CID):", parsed.args.description);
      } else {
        console.log("Parsed returned null for log:", log.topics[0]);
      }
    } catch (e) {
      console.error("ParseLog failed:", e.message, log.topics[0]);
    }
  }
}

main().catch(console.error);
