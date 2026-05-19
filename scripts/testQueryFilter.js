const { ethers } = require("ethers");
const fs = require('fs');

async function main() {
  const addrs = JSON.parse(fs.readFileSync('./backend/config/deployedAddresses.json'));
  const governorAddress = addrs.governorAddress;
  const { GOVERNOR_ABI, RPC_URL } = require('../backend/config/contractConfig');
  
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const contract = new ethers.Contract(governorAddress, GOVERNOR_ABI, provider);
  
  console.log("Querying logs for ProposalCreated...");
  const filter = contract.filters.ProposalCreated();
  const logs = await contract.queryFilter(filter, 0);
  console.log("Logs count:", logs.length);
  for (const log of logs) {
    console.log("Event Name:", log.eventName);
    console.log("Parsed Args:", log.args);
  }
}

main().catch(console.error);
