const {
  wormhole,
  Wormhole,
  TokenTransfer,
  amount,
} = require("@wormhole-foundation/sdk");
const evm = require("@wormhole-foundation/sdk/evm").default;
const solana = require("@wormhole-foundation/sdk/solana").default;
const { ethers } = require("ethers");
const { Keypair, Connection, Transaction } = require("@solana/web3.js");
const fs = require("fs");
const path = require("path");

/**
 * @param {string} ethereumPrivateKey - Ethereum private key
 * @param {Uint8Array} solanaSecretKey - Solana secret key
 * @param {string} amountStr - Amount to bridge
 * @param {Function} progressCallback - Optional callback for progress updates (phoneNumber, message)
 */
async function bridgeUSDCWithTokenBridge(
  ethereumPrivateKey,
  solanaSecretKey,
  amountStr,
  progressCallback = null,
  phoneNumber = null
) {
  console.log("\n🌉 Starting Wormhole Token Bridge...");
  console.log(`   Amount: ${amountStr} USDC`);
  console.log(`   ⚠️  Note: Will receive wrapped USDC on Solana (not native)`);

  try {
    // Initialize Wormhole for Testnet with platform loaders
    const wh = await wormhole("Testnet", [evm, solana]);
    console.log("✅ Wormhole SDK initialized");

    // Get chain contexts
    const ethChain = wh.getChain("Sepolia");
    const solChain = wh.getChain("Solana");

    // Setup Ethereum wallet
    const ethProvider = new ethers.JsonRpcProvider(
      process.env.ETHEREUM_RPC_URL ||
        "https://ethereum-sepolia-rpc.publicnode.com"
    );
    const ethWallet = new ethers.Wallet(ethereumPrivateKey, ethProvider);

    // Setup Solana wallet
    const solKeypair = Keypair.fromSecretKey(solanaSecretKey);
    const solConnection = new Connection(
      "https://api.devnet.solana.com",
      "confirmed"
    );

    // Create ChainAddress objects using Wormhole SDK
    const ethAddressStr = ethWallet.address;
    const solAddressStr = solKeypair.publicKey.toBase58();

    const ethAddress = Wormhole.chainAddress("Sepolia", ethAddressStr);
    const solAddress = Wormhole.chainAddress("Solana", solAddressStr);

    console.log(`   From: ${ethAddressStr}`);
    console.log(`   To: ${solAddressStr}`);

    // USDC token address on Sepolia - use Wormhole.tokenId
    const usdcAddress = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
    const token = Wormhole.tokenId("Sepolia", usdcAddress);

    // Parse amount (USDC has 6 decimals)
    const decimals = 6;
    const amt = amount.units(amount.parse(amountStr, decimals));

    console.log(`   Token: USDC (${usdcAddress})`);
    console.log(`   Amount: ${amt} (${amountStr} USDC)`);

    // Create Token Transfer
    console.log("\n📝 Creating Token Transfer...");
    const xfer = await wh.tokenTransfer(
      token, // TokenId { chain, address }
      amt, // amount as bigint
      ethAddress, // from ChainAddress
      solAddress, // to ChainAddress
      "TokenBridge" // protocol (manual redemption)
    );

    console.log("✅ Transfer object created");

    // Get quote (pass chain contexts, not chain names)
    const quote = await TokenTransfer.quoteTransfer(
      wh,
      ethChain,
      solChain,
      xfer.transfer
    );
    console.log("\n💵 Quote:");
    console.log(`   Source Token: ${amountStr} USDC`);
    console.log(
      `   Destination Token: ${ethers.formatUnits(
        quote.destinationToken.amount,
        6
      )} wrapped USDC`
    );
    console.log(`   Bridge Fee: ~0.0001 SOL`);

    // Initiate transfer on Ethereum
    console.log("\n🚀 Initiating transfer on Sepolia...");

    // Create Ethereum signer
    const ethSigner = {
      chain: () => "Sepolia",
      address: () => ethWallet.address,
      signAndSend: async (txs) => {
        const txids = [];
        for (const tx of txs) {
          console.log(`   📝 Signing tx...`);
          console.log(`   To: ${tx.transaction.to}`);
          console.log(`   Data: ${tx.transaction.data?.substring(0, 66)}...`);
          const sentTx = await ethWallet.sendTransaction(tx.transaction);
          console.log(`   ⏳ Waiting for confirmation...`);
          const receipt = await sentTx.wait();
          console.log(`   ✅ Confirmed: ${receipt.hash}`);
          txids.push(receipt.hash);
        }
        return txids;
      },
    };

    const srcTxids = await xfer.initiateTransfer(ethSigner);
    console.log(`\n✅ Lock TX: ${srcTxids[srcTxids.length - 1]}`);

    // Send progress update: Ethereum TX confirmed
    if (progressCallback) {
      const ethTx = srcTxids[srcTxids.length - 1];
      const message =
        `✅ *Ethereum Transaction Confirmed!*\n\n` +
        `🔗 *Etherscan:* https://sepolia.etherscan.io/tx/${ethTx}\n\n` +
        `⏳ *Next Step:* Waiting for Wormhole VAA generation...\n` +
        `⏱️ *Expected Time:* ~30 minutes on testnet\n\n` +
        `🌐 *Wormhole Status:* https://wormholescan.io/#/tx/${ethTx}?network=TESTNET\n` +
        `🔍 *Check Destination:* https://explorer.solana.com/address/${solKeypair.publicKey.toBase58()}?cluster=devnet\n\n` +
        `_You will be notified when the bridge completes._`;
      try {
        await progressCallback(message);
      } catch (err) {
        console.log(`   ⚠️  Progress callback error: ${err.message}`);
      }
    }

    // Wait for Wormhole VAA with controlled retry logic
    console.log("\n⏳ Waiting for Wormhole attestation (VAA)...");
    console.log("   This uses Wormhole Guardians, NOT Circle API");
    console.log("   ⚠️  Testnet may take 15-30 minutes for VAA generation");
    console.log("   Checking every 15 seconds for up to 30 minutes...");

    let attestIds;
    const maxAttempts = 120; // 120 * 15 seconds = 30 minutes
    const retryDelay = 15000; // 15 seconds

    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          console.log(`   Attempt ${attempt + 1}/${maxAttempts}...`);
          attestIds = await xfer.fetchAttestation(5000); // 5 second timeout per attempt
          console.log(`✅ Got VAA: ${attestIds[0]}`);
          break; // Success, exit the loop
        } catch (attemptError) {
          if (attempt < maxAttempts - 1) {
            console.log(
              `   VAA not ready yet, waiting ${retryDelay / 1000} seconds...`
            );
            await new Promise((resolve) => setTimeout(resolve, retryDelay));
          } else {
            throw new Error(
              `VAA not available after ${maxAttempts} attempts (${
                (maxAttempts * retryDelay) / 1000 / 60
              } minutes)`
            );
          }
        }
      }
    } catch (vaaError) {
      console.log(
        "\n⚠️  VAA not ready yet (testnet can take up to 30 minutes)"
      );
      console.log("   Saving transaction for manual claim...");

      // Save pending bridge for later claim
      const pendingBridge = {
        ethereumTx: srcTxids[srcTxids.length - 1],
        timestamp: new Date().toISOString(),
        amount: amountStr,
        solanaWallet: solKeypair.publicKey.toBase58(),
        phone: phoneNumber,
        status: "pending",
        wormholescanUrl: `https://wormholescan.io/#/tx/${
          srcTxids[srcTxids.length - 1]
        }?network=TESTNET`,
      };

      const pendingFile = path.join(__dirname, "pending_bridges.json");
      let pending = [];
      if (fs.existsSync(pendingFile)) {
        pending = JSON.parse(fs.readFileSync(pendingFile, "utf-8"));
      }
      pending.push(pendingBridge);
      fs.writeFileSync(pendingFile, JSON.stringify(pending, null, 2));

      console.log(`\n📋 Transaction saved to pending_bridges.json`);
      console.log(`\n🔧 To claim manually after VAA is ready (30+ min):`);
      console.log(`   cd backend`);
      console.log(`   node claimSimple.js ${srcTxids[srcTxids.length - 1]}`);
      console.log(`\n🌐 Check status: ${pendingBridge.wormholescanUrl}`);

      // Send progress update: VAA timeout, bridge pending
      if (progressCallback) {
        const ethTx = srcTxids[srcTxids.length - 1];
        const message =
          `⏳ *Bridge In Progress*\n\n` +
          `Your Ethereum transaction was successful, but the VAA is still being generated.\n\n` +
          `🔗 *Ethereum TX:* https://sepolia.etherscan.io/tx/${ethTx}\n` +
          `🌐 *Track Status:* https://wormholescan.io/#/tx/${ethTx}?network=TESTNET\n\n` +
          `⏱️ *VAA Generation:* Can take 30-45 minutes on testnet\n\n` +
          `✅ *Don't worry!* Your funds are safe and locked on Ethereum.\n` +
          `We'll automatically retry claiming in the background and notify you when complete.`;
        try {
          await progressCallback(message);
        } catch (err) {
          console.log(`   ⚠️  Progress callback error: ${err.message}`);
        }
      }

      // Try to claim in background after a delay
      console.log(
        `\n🤖 Will auto-retry claim in background after 35 minutes...`
      );
      setImmediate(() => {
        setTimeout(() => {
          console.log(
            `\n🔄 Auto-retrying claim for ${srcTxids[srcTxids.length - 1]}...`
          );
          retryClaimInBackground(
            srcTxids[srcTxids.length - 1],
            solKeypair,
            progressCallback
          );
        }, 35 * 60 * 1000); // 35 minutes (to be safe)
      });

      return {
        success: true,
        pending: true,
        ethereumTx: srcTxids[srcTxids.length - 1],
        amount: amountStr,
        message:
          "Bridge initiated! VAA pending (30+ min). Will auto-claim when ready.",
        wormholescanUrl: pendingBridge.wormholescanUrl,
        manualClaimCommand: "node backend/claimSimple.js",
      };
    }

    // Complete transfer on Solana
    console.log("\n🎯 Completing transfer on Solana...");

    // Create Solana signer
    const solSigner = {
      chain: () => "Solana",
      address: () => solKeypair.publicKey.toBase58(),
      signAndSend: async (txs) => {
        const results = [];
        for (const tx of txs) {
          console.log(`   📝 Processing: ${tx.description || "transaction"}`);

          // Handle different transaction formats
          let transaction;
          if (
            tx.transaction &&
            tx.transaction.transaction &&
            tx.transaction.transaction instanceof Transaction
          ) {
            transaction = tx.transaction.transaction;
          } else if (tx.transaction instanceof Transaction) {
            transaction = tx.transaction;
          } else {
            console.log("     ⚠️  Unknown transaction format, skipping...");
            continue;
          }

          // Get recent blockhash
          const { blockhash } = await solConnection.getLatestBlockhash();
          transaction.recentBlockhash = blockhash;
          transaction.feePayer = solKeypair.publicKey;

          // Collect all valid signers
          const signers = [solKeypair];
          if (tx.transaction.signers && Array.isArray(tx.transaction.signers)) {
            // Filter out undefined/null signers
            const additionalSigners = tx.transaction.signers.filter(
              (s) => s && s.publicKey
            );
            console.log(
              `     Found ${additionalSigners.length} additional signer(s)`
            );
            signers.push(...additionalSigners);
          }

          // Sign with all signers
          transaction.sign(...signers);

          console.log(`   ⏳ Sending to Solana...`);
          const sig = await solConnection.sendRawTransaction(
            transaction.serialize(),
            { skipPreflight: false, preflightCommitment: "confirmed" }
          );

          console.log(`     ⏳ Confirming: ${sig}`);
          await solConnection.confirmTransaction(sig, "confirmed");
          console.log(`     ✅ Confirmed: ${sig}`);

          results.push({ id: sig });
        }
        return results;
      },
    };

    let dstTxids;
    let lastSolTx;

    try {
      dstTxids = await xfer.completeTransfer(solSigner);
      lastSolTx =
        dstTxids[dstTxids.length - 1]?.id || dstTxids[dstTxids.length - 1];
      console.log(`\n✅ Mint TX: ${lastSolTx}`);
    } catch (solanaError) {
      console.error("\n❌ Solana redemption failed:", solanaError.message);
      console.log("   Saving to pending for manual retry...");

      // Save pending bridge for later claim
      const pendingBridge = {
        ethereumTx: srcTxids[srcTxids.length - 1],
        timestamp: new Date().toISOString(),
        amount: amountStr,
        solanaWallet: solKeypair.publicKey.toBase58(),
        wormholescanUrl: `https://wormholescan.io/#/tx/${
          srcTxids[srcTxids.length - 1]
        }?network=TESTNET`,
      };

      const pendingFile = path.join(__dirname, "pending_bridges.json");
      let pending = [];
      if (fs.existsSync(pendingFile)) {
        pending = JSON.parse(fs.readFileSync(pendingFile, "utf-8"));
      }
      pending.push(pendingBridge);
      fs.writeFileSync(pendingFile, JSON.stringify(pending, null, 2));

      console.log(`\n📋 Transaction saved to pending_bridges.json`);
      console.log(`\n🔧 To claim manually:`);
      console.log(`   node claimSimple.js ${srcTxids[srcTxids.length - 1]}`);

      // Send progress update: Solana redemption failed
      if (progressCallback) {
        const ethTx = srcTxids[srcTxids.length - 1];
        const message =
          `⚠️ *Bridge Redemption Failed*\n\n` +
          `Your Ethereum transaction succeeded and VAA is ready, but Solana redemption encountered an error.\n\n` +
          `🔗 *Ethereum TX:* https://sepolia.etherscan.io/tx/${ethTx}\n` +
          `🌐 *Track Status:* https://wormholescan.io/#/tx/${ethTx}?network=TESTNET\n\n` +
          `✅ *Don't worry!* Your funds are safe. The transaction has been saved and can be retried.\n` +
          `We'll automatically retry claiming soon.`;
        try {
          await progressCallback(message);
        } catch (err) {
          console.log(`   ⚠️  Progress callback error: ${err.message}`);
        }
      }

      // Try to claim in background after a short delay (VAA is ready, just need to retry)
      console.log(
        `\n🤖 Will auto-retry claim in background after 2 minutes...`
      );
      setImmediate(() => {
        setTimeout(() => {
          console.log(
            `\n🔄 Auto-retrying claim for ${srcTxids[srcTxids.length - 1]}...`
          );
          retryClaimInBackground(
            srcTxids[srcTxids.length - 1],
            solKeypair,
            progressCallback
          );
        }, 2 * 60 * 1000); // 2 minutes (VAA is ready, just retry quickly)
      });

      return {
        success: true,
        pending: true,
        ethereumTx: srcTxids[srcTxids.length - 1],
        amount: amountStr,
        message:
          "VAA ready but Solana redemption failed. Will auto-retry in 2 minutes.",
        wormholescanUrl: pendingBridge.wormholescanUrl,
        error: solanaError.message,
      };
    }

    // Send progress update: Bridge complete
    // NOTE: Completion message is handled by higher-level function (bridgeUSDCToSolana)
    // to avoid duplicate messages
    /*
    if (progressCallback) {
      const ethTx = srcTxids[srcTxids.length - 1];
      const solTx = lastSolTx;
      const message =
        `🎉 *Bridge Complete!*\n\n` +
        `✅ Successfully bridged ${amountStr} USDC from Ethereum to Solana!\n\n` +
        `🔗 *Ethereum TX:* https://sepolia.etherscan.io/tx/${ethTx}\n` +
        `🔗 *Solana TX:* https://explorer.solana.com/tx/${solTx}?cluster=devnet\n\n` +
        `💰 *Wrapped USDC* is now in your Solana wallet.\n` +
        `_Note: This is Wormhole-wrapped USDC, not Circle native USDC._`;
      try {
        await progressCallback(message);
      } catch (err) {
        console.log(`   ⚠️  Progress callback error: ${err.message}`);
      }
    }
    */

    console.log(
      `\n🎉 Success! ${amountStr} wrapped USDC transferred to Solana!`
    );
    console.log(
      `   ⚠️  Note: This is Wormhole-wrapped USDC, not Circle native USDC`
    );

    return {
      success: true,
      ethereumTx: srcTxids[srcTxids.length - 1],
      solanaTx: lastSolTx,
      amount: amountStr,
      tokenType: "Wormhole-wrapped USDC",
      explorerUrls: {
        ethereum: `https://sepolia.etherscan.io/tx/${
          srcTxids[srcTxids.length - 1]
        }`,
        solana: `https://explorer.solana.com/tx/${lastSolTx}?cluster=devnet`,
        wormhole: `https://wormholescan.io/#/tx/${
          srcTxids[srcTxids.length - 1]
        }?network=TESTNET`,
      },
    };
  } catch (error) {
    console.error("❌ Token Bridge error:", error);
    throw error;
  }
}

/**
 * Background function to retry claiming after VAA is ready, then swap to SOL
 * @param {string} ethereumTxHash - The Ethereum transaction hash
 * @param {Keypair} solanaKeypair - The Solana keypair for claiming
 * @param {Function} progressCallback - Optional callback for progress updates
 * @param {boolean} performSwap - Whether to swap USDC to SOL after claiming (default: true)
 */
async function retryClaimInBackground(
  ethereumTxHash,
  solanaKeypair,
  progressCallback = null,
  performSwap = true
) {
  try {
    const { claimPendingBridge } = require("./claimSimple.js");
    console.log(`\n🔄 Attempting to claim bridge: ${ethereumTxHash}`);

    const result = await claimPendingBridge(ethereumTxHash, solanaKeypair);

    console.log(`✅ Successfully claimed bridge in background!`);

    // Bridge complete - send success notification
    if (progressCallback && result.solanaTx) {
      const message =
        `🎉 *Bridge Complete!*\n\n` +
        `✅ Your delayed bridge has been automatically claimed!\n\n` +
        `🔗 *Ethereum TX:* https://sepolia.etherscan.io/tx/${ethereumTxHash}\n` +
        `🔗 *Solana TX:* https://explorer.solana.com/tx/${result.solanaTx}?cluster=devnet\n\n` +
        `💰 *Wrapped USDC* is now in your Solana wallet.`;
      try {
        await progressCallback(message);
      } catch (err) {
        console.log(`   ⚠️  Progress callback error: ${err.message}`);
      }
    }

    // Remove from pending list
    const pendingFile = path.join(__dirname, "pending_bridges.json");
    if (fs.existsSync(pendingFile)) {
      let pending = JSON.parse(fs.readFileSync(pendingFile, "utf-0"));
      pending = pending.filter((p) => p.ethereumTx !== ethereumTxHash);
      fs.writeFileSync(pendingFile, JSON.stringify(pending, null, 2));
    }
  } catch (error) {
    console.error(
      `❌ Background claim failed for ${ethereumTxHash}:`,
      error.message
    );
    console.log(
      `   You can manually claim using: node backend/claimSimple.js ${ethereumTxHash}`
    );

    // Send failure notification
    if (progressCallback) {
      const message =
        `⚠️ *Auto-Claim Failed*\n\n` +
        `The automatic claim for your bridge failed. Your funds are safe!\n\n` +
        `🔗 *Ethereum TX:* https://sepolia.etherscan.io/tx/${ethereumTxHash}\n\n` +
        `Please contact support or try manual claiming.`;
      try {
        await progressCallback(message);
      } catch (err) {
        console.log(`   ⚠️  Progress callback error: ${err.message}`);
      }
    }
  }
}

module.exports = {
  bridgeUSDCWithTokenBridge,
  retryClaimInBackground,
};
