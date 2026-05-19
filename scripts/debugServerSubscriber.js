const { ethers } = require("ethers");
const fs = require('fs');

async function main() {
  const addrs = JSON.parse(fs.readFileSync('./backend/config/deployedAddresses.json'));
  const governorAddress = addrs.governorAddress;
  const { GOVERNOR_ABI, RPC_URL } = require('../backend/config/contractConfig');
  
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const contract = new ethers.Contract(governorAddress, GOVERNOR_ABI, provider);
  
  const events = ['ProposalCreated', 'VoteCast', 'VoteCommitted', 'VoteRevealed'];
  
  for (const eventName of events) {
    console.log(`\n=== Subscribing to ${eventName} ===`);
    try {
      const filter = contract.filters[eventName]();
      console.log(`Filter properties:`, Object.keys(filter), filter);
      
      const logs = await provider.getLogs({ ...filter, fromBlock: 0 });
      console.log(`Logs found: ${logs.length}`);
      
      let parsedCount = 0;
      let matchCount = 0;
      
      for (const log of logs) {
        try {
          const parsed = contract.interface.parseLog(log);
          if (parsed) {
            parsedCount++;
            if (parsed.name === eventName) {
              matchCount++;
              if (matchCount <= 2) {
                console.log(`  Match ${matchCount}: proposalId=${parsed.args[0] || parsed.args.proposalId}`);
              }
            }
          }
        } catch (e) {
          console.error(`  Parse error:`, e.message);
        }
      }
      console.log(`Parsed count: ${parsedCount}, Match count: ${matchCount}`);
    } catch (err) {
      console.error(`Error for ${eventName}:`, err.message);
    }
  }
}

main().catch(console.error);
