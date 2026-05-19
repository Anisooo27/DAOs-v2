const { ethers } = require("hardhat");
const fs = require('fs');

async function main() {
  const [deployer, account1, account2] = await ethers.getSigners();
  const wallet = account2; // Using account 2 as requested in verification
  
  const addrs = JSON.parse(fs.readFileSync('./backend/config/deployedAddresses.json'));
  const deployedAddress = addrs.tokenAddress;
  
  console.log(`Connecting to GOVToken at: ${deployedAddress}`);
  const gov = await ethers.getContractAt("GOVToken", deployedAddress);
  
  console.log(`\nBefore Mint:`);
  console.log("Balance:", ethers.formatEther(await gov.balanceOf(wallet.address)));
  console.log("Total Supply:", ethers.formatEther(await gov.totalSupply()));
  
  console.log(`\nExecuting faucetMint() for ${wallet.address}...`);
  try {
      const tx = await gov.connect(wallet).faucetMint(ethers.parseEther("1000"));
      await tx.wait();
      console.log("✅ Mint successful");
  } catch (err) {
      console.log("❌ Mint failed:", err.message);
  }
  
  console.log(`\nAfter Mint:`);
  console.log("Balance:", ethers.formatEther(await gov.balanceOf(wallet.address)));
  console.log("Total Supply:", ethers.formatEther(await gov.totalSupply()));
}

main().catch(console.error);
