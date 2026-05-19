const { ethers } = require("ethers");
const fs = require('fs');

async function main() {
  const addrs = JSON.parse(fs.readFileSync('./backend/config/deployedAddresses.json'));
  const governorAddress = addrs.governorAddress;
  const { GOVERNOR_ABI } = require('../backend/config/contractConfig');
  
  const provider = new ethers.JsonRpcProvider("http://127.0.0.1:8545");
  const gov = new ethers.Contract(governorAddress, GOVERNOR_ABI, provider);
  
  const events = ['VoteCast', 'VoteRevealed'];
  for (const name of events) {
    console.log(`\n--- Logs for ${name} ---`);
    const filter = gov.filters[name]();
    const logs = await provider.getLogs({ ...filter, fromBlock: 0 });
    console.log("Count:", logs.length);
    for (const log of logs) {
      try {
        const parsed = gov.interface.parseLog(log);
        if (parsed) {
          console.log("Parsed Args:", parsed.args);
        }
      } catch (e) {
        console.error("Failed parsing:", e.message);
      }
    }
  }
}

main().catch(console.error);
