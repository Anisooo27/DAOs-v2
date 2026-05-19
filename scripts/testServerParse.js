const { ethers } = require("ethers");
const fs = require('fs');

async function main() {
  const addrs = JSON.parse(fs.readFileSync('./backend/config/deployedAddresses.json'));
  const governorAddress = addrs.governorAddress;
  const { GOVERNOR_ABI } = require('../backend/config/contractConfig');
  
  const provider = new ethers.JsonRpcProvider("http://127.0.0.1:8545");
  const gov = new ethers.Contract(governorAddress, GOVERNOR_ABI, provider);
  
  const filter = gov.filters.ProposalCreated();
  const logs = await provider.getLogs({ ...filter, fromBlock: 0 });
  console.log("Logs count:", logs.length);
  
  for (const log of logs) {
    try {
      const parsed = gov.interface.parseLog(log);
      if (parsed) {
        console.log("Parsed proposal ID:", parsed.args.proposalId.toString());
        const args = [...parsed.args];
        console.log("Length of spread args:", args.length);
        console.log("0:", args[0]?.toString());
        console.log("1:", args[1]);
        console.log("8:", args[8]);
      } else {
        console.log("Parsed is null");
      }
    } catch (e) {
      console.error("ParseLog failed:", e.message);
    }
  }
}

main().catch(console.error);
