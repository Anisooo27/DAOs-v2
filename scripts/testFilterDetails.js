const { ethers } = require("ethers");

async function main() {
  const provider = new ethers.JsonRpcProvider("http://127.0.0.1:8545");
  const abi = ["event ProposalCreated(uint256 proposalId)"];
  const contract = new ethers.Contract("0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0", abi, provider);
  
  const filter = contract.filters.ProposalCreated();
  console.log("Filter constructor:", filter.constructor.name);
  console.log("Keys of filter:", Object.keys(filter));
  console.log("address property:", filter.address);
  console.log("topics property:", filter.topics);
  console.log("JSON stringify:", JSON.stringify(filter));
  
  // Let's see if we can resolve it using contract.interface
  const topicHash = filter.fragment.topicHash;
  console.log("Topic hash from fragment:", topicHash);
}

main().catch(console.error);
