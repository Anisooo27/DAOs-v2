require('dotenv').config();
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
  console.log('[patch] Successfully patched Ethers FilterId subscribers.');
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
  console.log('Backend starting. MongoDB dependency completely removed.');

  const freshAddrs = getAddresses();
  const liveGovernorAddress = freshAddrs.governorAddress || GOVERNOR_ADDRESS;

  async function subscribeToEvent(contract, eventName, handler, provider) {
    try {
      const filter = contract.filters[eventName]();
      const logs = await contract.queryFilter(filter, 0);
      if (logs && logs.length > 0) {
        logs.forEach(log => {
          try {
            if (log.eventName === eventName) {
              handler(...log.args);
            }
          } catch (e) {}
        });
      }
    } catch (err) {
      console.error(`[ERROR] Failed to fetch historical logs for ${eventName}:`, err.message);
    }

    const safeHandler = (...results) => {
      if (!results || results.length === 0) return;
      handler(...results);
    };

    contract.once(eventName, (...results) => {
      safeHandler(...results);
      contract.on(eventName, safeHandler);
    });
  }

  const trackedProposals = new Map();
  const loggedStates = new Set();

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
    
    // Clean logging of Governor events
    subscribeToEvent(governorContract, 'ProposalCreated', (...args) => {
      try {
        const [proposalId, proposer,,,,,,,description] = args;
        if (!proposalId) return;
        console.log(`\n[EVENT] ProposalCreated: ${proposalId.toString()}`);
        console.log(`   Proposer: ${proposer}`);
        console.log(`   CID: ${description}`);
        
        // Track for post-tally state checking
        trackedProposals.set(proposalId.toString(), true);
        checkProposalState(proposalId, governorContract);
      } catch (err) {
        console.error('[ERROR] EventSubscriber failed for ProposalCreated:', err.message);
      }
    }, evtProvider);

    subscribeToEvent(governorContract, 'VoteCast', (...args) => {
      try {
        const [voter, proposalId, support, weight] = args;
        if (!voter) return;
        const supportLabel = support === 0n || support === 0 ? 'Against' : support === 1n || support === 1 ? 'For' : 'Abstain';
        const formattedWeight = weight ? ethers.formatEther(weight) : '0';
        console.log(`\n[EVENT] VoteCast: ${proposalId.toString()} choice=${supportLabel} by ${voter} (quadraticWeight=${formattedWeight})`);
      } catch (err) {
        console.error('[ERROR] EventSubscriber failed for VoteCast:', err.message);
      }
    }, evtProvider);

    subscribeToEvent(governorContract, 'VoteCommitted', (...args) => {
      try {
        const [proposalId, voter, commitment] = args;
        if (!proposalId) return;
        console.log(`\n[EVENT] VoteCommitted: ${proposalId.toString()} by ${voter} (${commitment})`);
      } catch (err) {
        console.error('[ERROR] EventSubscriber failed for VoteCommitted:', err.message);
      }
    }, evtProvider);

    subscribeToEvent(governorContract, 'VoteRevealed', (...args) => {
      try {
        const [proposalId, voter, support, quadraticWeight] = args;
        if (!proposalId) return;
        const supportLabel = support === 0n || support === 0 ? 'Against' : support === 1n || support === 1 ? 'For' : 'Abstain';
        const formattedWeight = quadraticWeight ? ethers.formatEther(quadraticWeight) : '0';
        console.log(`\n[EVENT] VoteRevealed: ${proposalId.toString()} choice=${supportLabel} by ${voter} (quadraticWeight=${formattedWeight})`);
      } catch (err) {
        console.error('[ERROR] EventSubscriber failed for VoteRevealed:', err.message);
      }
    }, evtProvider);

    subscribeToEvent(governorContract, 'RevealRejected', (...args) => {
      try {
        const [proposalId, voter, reason] = args;
        if (!proposalId) return;
        console.log(`\n[EVENT] RevealRejected: ${proposalId.toString()} by ${voter} (${reason})`);
      } catch (err) {
        console.error('[ERROR] EventSubscriber failed for RevealRejected:', err.message);
      }
    }, evtProvider);

    subscribeToEvent(governorContract, 'VoteRejected', (...args) => {
      try {
        const [proposalId, voter, reason] = args;
        if (!proposalId) return;
        console.log(`\n[EVENT] VoteRejected: ${proposalId.toString()} by ${voter} (${reason})`);
      } catch (err) {
        console.error('[ERROR] EventSubscriber failed for VoteRejected:', err.message);
      }
    }, evtProvider);

    subscribeToEvent(governorContract, 'ProposalQueued', (...args) => {
      try {
        const [proposalId] = args;
        if (!proposalId) return;
        console.log(`\n[EVENT] ProposalQueued: ${proposalId.toString()}`);
      } catch (err) {
        console.error('[ERROR] EventSubscriber failed for ProposalQueued:', err.message);
      }
    }, evtProvider);

    subscribeToEvent(governorContract, 'ProposalExecuted', (...args) => {
      try {
        const [proposalId] = args;
        if (!proposalId) return;
        console.log(`\n[EVENT] ProposalExecuted: ${proposalId.toString()}`);
        console.log(`   Execution completed successfully on-chain!`);
      } catch (err) {
        console.error('[ERROR] EventSubscriber failed for ProposalExecuted:', err.message);
      }
    }, evtProvider);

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
    
    subscribeToEvent(tokenContract, 'Transfer', (...args) => {
      try {
        const [from, to, value] = args;
        if (!from) return;
        const amount = ethers.formatEther(value);
        if (from === ethers.ZeroAddress) {
          console.log(`\n[EVENT] FaucetMint: ${amount} GOV minted to ${to}`);
        } else {
          console.log(`\n[EVENT] Transfer: ${amount} GOV from ${from} to ${to}`);
        }
      } catch (err) {
        console.error('[ERROR] EventSubscriber failed for Transfer — skipping iteration');
      }
    }, evtProvider);
    
    console.log('[on-chain] Listening for Transfer events on ' + freshAddrs.tokenAddress);
  }

  app.listen(PORT, '0.0.0.0', () => console.log(`Backend server running on port ${PORT}`));
}

module.exports = app;