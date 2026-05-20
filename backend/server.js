const originalLog = console.log;
console.log = () => {};
require('dotenv').config();
console.log = originalLog;
const express = require('express');
const cors = require('cors');
const { ethers } = require('ethers');

// Monkeypatch FilterIdEventSubscriber to avoid Ethers v6 polling crash on Hardhat
try {
  const { FilterIdEventSubscriber, FilterIdPendingSubscriber } = require('./node_modules/ethers/lib.commonjs/providers/subscriber-filterid.js');
  if (FilterIdEventSubscriber && FilterIdEventSubscriber.prototype) {
    const origEmit = FilterIdEventSubscriber.prototype._emitResults;
    FilterIdEventSubscriber.prototype._emitResults = async function(provider, results) {
      if (!results || results.length === 0) return;
      return origEmit.call(this, provider, results);
    };
  }
  if (FilterIdPendingSubscriber && FilterIdPendingSubscriber.prototype) {
    const origEmit = FilterIdPendingSubscriber.prototype._emitResults;
    FilterIdPendingSubscriber.prototype._emitResults = async function(provider, results) {
      if (!results || results.length === 0) return;
      return origEmit.call(this, provider, results);
    };
  }
  // console.log('[patch] Successfully patched Ethers FilterId subscribers.');
} catch (e) {
  console.warn('[patch] Failed to patch Ethers:', e.message);
}

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const {
  GOVERNOR_ABI,
  GOVERNOR_ADDRESS,
  TREASURY_ADDRESS,
  RPC_URL,
  isConfigured
} = require('./config/contractConfig');

const ADDRESSES_PATH = path.join(__dirname, 'config', 'deployedAddresses.json');

function getAddresses() {
  try {
    if (fs.existsSync(ADDRESSES_PATH)) {
      return JSON.parse(fs.readFileSync(ADDRESSES_PATH, 'utf8'));
    }
  } catch (e) {
    console.warn('[config] Could not read deployedAddresses.json:', e.message);
  }
  return { governorAddress: GOVERNOR_ADDRESS, treasuryAddress: TREASURY_ADDRESS };
}

const app = express();
app.use(express.json());
app.use(cors());

// Mock IPFS Store
const ipfsStore = new Map();

app.post('/ipfs/upload', (req, res) => {
  const data = JSON.stringify(req.body);
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  const cid = 'Qm' + hash.substring(0, 44);
  ipfsStore.set(cid, req.body);
  console.log(`[IPFS] Uploaded metadata, CID: ${cid}`);
  res.json({ cid });
});

app.get('/ipfs/gateway/:cid', (req, res) => {
  const data = ipfsStore.get(req.params.cid);
  if (data) {
    res.json(data);
  } else {
    res.status(404).json({ error: 'Not found' });
  }
});

app.get('/config/contract', (req, res) => {
  const addrs = getAddresses();
  res.json({ 
    governorAddress: addrs.governorAddress,
    treasuryAddress: addrs.treasuryAddress,
    tokenAddress: addrs.tokenAddress
  });
});

app.get('/membership/:address', async (req, res) => {
  try {
    const { address } = req.params;
    let govBalance = '0';
    const addrs = getAddresses();
    if (addrs.tokenAddress) {
      const rpcProvider = new ethers.JsonRpcProvider(RPC_URL);
      const TOKEN_ABI = ['function balanceOf(address account) view returns (uint256)'];
      const tokenContract = new ethers.Contract(addrs.tokenAddress, TOKEN_ABI, rpcProvider);
      govBalance = (await tokenContract.balanceOf(address)).toString();
    }
    return res.json({ govBalance });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// Helper for block mining (time travel)
app.post('/rpc/mine', async (req, res) => {
  try {
    const { blocks, seconds, proposalId } = req.body;
    const provider = new ethers.JsonRpcProvider(RPC_URL);
    if (seconds) {
      await provider.send('evm_increaseTime', [Number(seconds)]);
      await provider.send('evm_mine', []);
      console.log(`[RPC] Increased time by ${seconds} seconds.`);
    }
    if (blocks) {
      await provider.send('hardhat_mine', ['0x' + Number(blocks).toString(16)]);
      console.log(`[RPC] Mined ${blocks} blocks.`);
    }

    if (proposalId) {
      const addrs = getAddresses();
      if (addrs.governorAddress) {
        const GOV_ABI = ['function state(uint256) view returns (uint8)'];
        const govContract = new ethers.Contract(addrs.governorAddress, GOV_ABI, provider);
        try {
          const s = Number(await govContract.state(proposalId));
          const proposalIdStr = proposalId.toString();
          if (s === 3) {
            console.log(`\n[EVENT] ProposalDefeated: ${proposalIdStr}`);
          } else if (s === 4) {
            console.log(`\n[EVENT] ProposalSucceeded: ${proposalIdStr}`);
          }
        } catch (e) {
          console.error(`[ERROR] Proposal state check failed for ${proposalId}`);
        }
      }
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/rpc/log-vote-error', (req, res) => {
  const { wallet, proposalId, errorType } = req.body;
  if (errorType === 'duplicate' && wallet && proposalId) {
    const shortId = proposalId.toString().slice(0, 15) + '...';
    console.log(`\n[EVENT] VoteRejected: ${shortId} by ${wallet} (duplicate commit)`);
  }
  res.json({ success: true });
});

if (require.main === module) {
  const PORT = process.env.PORT || 5000;
  // console.log('Backend starting. MongoDB dependency completely removed.');

  const freshAddrs = getAddresses();
  const liveGovernorAddress = freshAddrs.governorAddress || GOVERNOR_ADDRESS;

  const trackedProposals = new Map();
  const loggedStates = new Set();
  const loggedEvents = new Set(); // For deduplication

  function getLogInfo(log) {
    const actual = (log && log.log) ? log.log : log;
    return {
      txHash: actual ? actual.transactionHash : undefined,
      logIndex: actual ? actual.index : undefined
    };
  }

  function deduplicateAndLog(txHash, logIndex, logMsg) {
    if (!txHash || logIndex === undefined || logIndex === null) {
      return false;
    }
    const key = `${txHash}-${logIndex}`;
    if (!loggedEvents.has(key)) {
      loggedEvents.add(key);
      console.log(logMsg);
      return true;
    }
    return false;
  }

  async function checkProposalState(proposalId, governorContract) {
    try {
      const proposalIdStr = proposalId.toString();
      const s = Number(await governorContract.state(proposalId));
      
      if (s === 3) { // Defeated
        const key = `${proposalIdStr}-defeated`;
        if (!loggedStates.has(key)) {
          loggedStates.add(key);
          console.log(`\n[EVENT] ProposalDefeated: ${proposalIdStr}`);
        }
      } else if (s === 4) { // Succeeded
        const key = `${proposalIdStr}-succeeded`;
        if (!loggedStates.has(key)) {
          loggedStates.add(key);
          console.log(`\n[EVENT] ProposalSucceeded: ${proposalIdStr}`);
        }
      } else if (s === 5 || s === 7) { // Queued or Executed implies Succeeded in the past
        const succeedKey = `${proposalIdStr}-succeeded`;
        if (!loggedStates.has(succeedKey)) {
          loggedStates.add(succeedKey);
          console.log(`\n[EVENT] ProposalSucceeded: ${proposalIdStr}`);
        }
      }
    } catch (e) {
      // Ignore errors if proposal is not yet on-chain
    }
  }

  if (liveGovernorAddress) {
    const evtProvider = new ethers.JsonRpcProvider(RPC_URL);
    const governorContract = new ethers.Contract(liveGovernorAddress, GOVERNOR_ABI, evtProvider);
    
    // Global Listeners for events
    const handlers = {
      'ProposalCreated': (log, args) => {
        const [proposalId, proposer,,,,,,,description] = args;
        if (!proposalId) return;
        const msg = `\n[EVENT] ProposalCreated: ${proposalId.toString()}\n   Proposer: ${proposer}\n   CID: ${description}`;
        const { txHash, logIndex } = getLogInfo(log);
        if (deduplicateAndLog(txHash, logIndex, msg)) {
          trackedProposals.set(proposalId.toString(), true);
          checkProposalState(proposalId, governorContract);
        }
      },
      'VoteCast': (log, args) => {
        const [voter, proposalId, support, weight] = args;
        if (!voter) return;
        const supportLabel = support === 0n || support === 0 ? 'Against' : support === 1n || support === 1 ? 'For' : 'Abstain';
        const formattedWeight = weight ? ethers.formatEther(weight) : '0';
        const msg = `\n[EVENT] VoteCast: ${proposalId.toString()} choice=${supportLabel} by ${voter} (quadraticWeight=${formattedWeight})`;
        const { txHash, logIndex } = getLogInfo(log);
        deduplicateAndLog(txHash, logIndex, msg);
      },
      'VoteCommitted': (log, args) => {
        const [proposalId, voter, commitment] = args;
        if (!proposalId) return;
        const msg = `\n[EVENT] VoteCommitted: ${proposalId.toString()} by ${voter} (${commitment})`;
        const { txHash, logIndex } = getLogInfo(log);
        deduplicateAndLog(txHash, logIndex, msg);
      },
      'VoteRevealed': (log, args) => {
        const [proposalId, voter, support, quadraticWeight] = args;
        if (!proposalId) return;
        const supportLabel = support === 0n || support === 0 ? 'Against' : support === 1n || support === 1 ? 'For' : 'Abstain';
        const formattedWeight = quadraticWeight ? ethers.formatEther(quadraticWeight) : '0';
        const msg = `\n[EVENT] VoteRevealed: ${proposalId.toString()} choice=${supportLabel} by ${voter} (quadraticWeight=${formattedWeight})`;
        const { txHash, logIndex } = getLogInfo(log);
        deduplicateAndLog(txHash, logIndex, msg);
      },
      'RevealRejected': (log, args) => {
        const [proposalId, voter, reason] = args;
        if (!proposalId) return;
        const msg = `\n[EVENT] RevealRejected: ${proposalId.toString()} by ${voter} (${reason})`;
        const { txHash, logIndex } = getLogInfo(log);
        deduplicateAndLog(txHash, logIndex, msg);
      },
      'VoteRejected': (log, args) => {
        const [proposalId, voter, reason] = args;
        if (!proposalId) return;
        const msg = `\n[EVENT] VoteRejected: ${proposalId.toString()} by ${voter} (${reason})`;
        const { txHash, logIndex } = getLogInfo(log);
        deduplicateAndLog(txHash, logIndex, msg);
      },
      'ProposalQueued': (log, args) => {
        const [proposalId] = args;
        if (!proposalId) return;
        const msg = `\n[EVENT] ProposalQueued: ${proposalId.toString()}`;
        const { txHash, logIndex } = getLogInfo(log);
        deduplicateAndLog(txHash, logIndex, msg);
      },
      'ProposalExecuted': (log, args) => {
        const [proposalId] = args;
        if (!proposalId) return;
        const msg = `\n[EVENT] ProposalExecuted: ${proposalId.toString()}\n   Execution completed successfully on-chain!`;
        const { txHash, logIndex } = getLogInfo(log);
        deduplicateAndLog(txHash, logIndex, msg);
      }
    };

    const eventNames = Object.keys(handlers);
    const deploymentBlock = 0;
    
    async function fetchHistoricalLogs() {
      for (const eventName of eventNames) {
        try {
          const filter = governorContract.filters[eventName]();
          const logs = await governorContract.queryFilter(filter, deploymentBlock);
          logs.forEach(log => {
            try {
              handlers[eventName](log, log.args);
            } catch (e) {}
          });
        } catch (err) {
          console.error(`[ERROR] Failed to fetch historical logs for ${eventName}:`, err.message);
        }
      }
    }
    
    // Initial fetch of historical logs
    fetchHistoricalLogs();

    // Register simple global live listeners
    for (const eventName of eventNames) {
      governorContract.on(eventName, (...args) => {
        try {
          const log = args[args.length - 1];
          const eventArgs = (log && log.args) ? log.args : args.slice(0, -1);
          handlers[eventName](log, eventArgs);
        } catch (e) {
          console.error(`[ERROR] Error in live listener for ${eventName}:`, e.message);
        }
      });
    }

    // Watch for mining blocks to dynamically trigger Succeeded/Defeated checks
    evtProvider.on('block', async (blockNumber) => {
      for (const proposalIdStr of trackedProposals.keys()) {
        try {
          await checkProposalState(BigInt(proposalIdStr), governorContract);
        } catch (e) {}
      }
    });

    console.log('[on-chain] Listening for Governor events on ' + liveGovernorAddress);
  }

  if (freshAddrs.tokenAddress) {
    const evtProvider = new ethers.JsonRpcProvider(RPC_URL);
    const TOKEN_ABI = ['event Transfer(address indexed from, address indexed to, uint256 value)'];
    const tokenContract = new ethers.Contract(freshAddrs.tokenAddress, TOKEN_ABI, evtProvider);
    
    const handler = (log, args) => {
      const [from, to, value] = args;
      if (!from) return;
      const amount = ethers.formatEther(value);
      
      let msg = '';
      if (from === ethers.ZeroAddress) {
        msg = `\n[EVENT] FaucetMint: ${amount} GOV minted to ${to}`;
      } else {
        msg = `\n[EVENT] Transfer: ${amount} GOV from ${from} to ${to}`;
      }
      const { txHash, logIndex } = getLogInfo(log);
      deduplicateAndLog(txHash, logIndex, msg);
    };

    const fetchHistoricalTransfers = async () => {
      try {
        const filter = tokenContract.filters.Transfer();
        const logs = await tokenContract.queryFilter(filter, 0);
        logs.forEach(log => {
          try {
            handler(log, log.args);
          } catch(e) {}
        });
      } catch(e) {}
    };

    fetchHistoricalTransfers();

    // Register simple global live listener for Transfer/FaucetMint
    tokenContract.on('Transfer', (...args) => {
      try {
        const log = args[args.length - 1];
        const eventArgs = (log && log.args) ? log.args : args.slice(0, -1);
        handler(log, eventArgs);
      } catch (e) {
        console.error(`[ERROR] Error in live listener for Transfer:`, e.message);
      }
    });
    
    console.log('[on-chain] Listening for Transfer events on ' + freshAddrs.tokenAddress);
  }

  app.listen(PORT, '0.0.0.0', () => {});
}

module.exports = app;