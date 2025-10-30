/**
 * Simple Wormhole VAA Claim Script
 * Just claim the tokens that are waiting on Solana
 */

const { wormhole, amount } = require("@wormhole-foundation/sdk");
const evm = require("@wormhole-foundation/sdk/evm").default;
const solana = require("@wormhole-foundation/sdk/solana").default;
const { Connection, Keypair } = require("@solana/web3.js");
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

async function claimTokens(txHash = null) {
  try {
    if (!txHash) {
      throw new Error(
        "Transaction hash is required. Usage: node claimSimple.js <txHash>"
      );
    }

    console.log("\nManual Wormhole Token Claim for Transaction:");
    console.log(`   ${txHash}\n`);

    // Initialize Wormhole SDK
    const wh = await wormhole("Testnet", [evm, solana]);
    console.log("✅ Wormhole SDK initialized");

    // Get chains
    const ethChain = wh.getChain("Sepolia");
    const solChain = wh.getChain("Solana");

    // Load Solana wallet
    const walletPath = "./wallets/918446688785.json";
    const solanaKeyData = JSON.parse(fs.readFileSync(walletPath, "utf-8"));
    const solanaKeypair = Keypair.fromSecretKey(
      new Uint8Array(solanaKeyData.secretKey)
    );
    console.log(`✅ Loaded wallet: ${solanaKeypair.publicKey.toBase58()}`);

    // Get the transaction receipt from Ethereum
    console.log("\nFetching Ethereum transaction receipt...");
    const provider = new ethers.JsonRpcProvider(
      "https://ethereum-sepolia-rpc.publicnode.com"
    );
    const receipt = await provider.getTransactionReceipt(txHash);

    if (!receipt) {
      throw new Error("Transaction not found");
    }
    console.log("✅ Got transaction receipt");

    // Parse the Wormhole message from the logs
    console.log("\nParsing Wormhole message from logs...");
    const tokenBridgeAddress =
      "0xDB5492265f6038831E89f495670FF909aDe94bd9".toLowerCase();

    // Find LogMessagePublished event (topic0: 0x6eb224fb001ed210e379b335e35efe88672a8ce935d981a6896b27ffdf52a3b2)
    const logMessagePublishedTopic =
      "0x6eb224fb001ed210e379b335e35efe88672a8ce935d981a6896b27ffdf52a3b2";
    const wormholeLog = receipt.logs.find(
      (log) =>
        log.topics[0] === logMessagePublishedTopic &&
        log.address.toLowerCase() ===
          "0x4a8bc80ed5a4067f1ccf107057b8270e0cc11a78".toLowerCase() // Wormhole Core address
    );

    if (!wormholeLog) {
      throw new Error("No Wormhole message found in transaction logs");
    }

    // Decode the log to get sequence number
    const iface = new ethers.Interface([
      "event LogMessagePublished(address indexed sender, uint64 sequence, uint32 nonce, bytes payload, uint8 consistencyLevel)",
    ]);
    const parsed = iface.parseLog(wormholeLog);
    const sequence = parsed.args.sequence;

    console.log(`✅ Found Wormhole message - Sequence: ${sequence}`);

    // Now fetch the VAA using the exact emitter and sequence
    console.log("\nFetching VAA from Wormholescan...");
    console.log("   (This may take 30-60 seconds on testnet)");

    const emitterAddress = tokenBridgeAddress;

    try {
      // Format emitter address properly (remove 0x, pad to 64 chars)
      const formattedEmitter = emitterAddress
        .replace("0x", "")
        .toLowerCase()
        .padStart(64, "0");
      const apiUrl = `https://api.testnet.wormholescan.io/api/v1/vaas/10002/${formattedEmitter}/${sequence}`;

      console.log(`   API URL: ${apiUrl}`);

      // Try to fetch VAA using Wormholescan API directly
      const vaaResponse = await fetch(apiUrl);

      if (!vaaResponse.ok) {
        const errorText = await vaaResponse.text();
        throw new Error(
          `Wormholescan API error: ${vaaResponse.status} - ${errorText}`
        );
      }

      const vaaData = await vaaResponse.json();

      if (!vaaData.data || !vaaData.data.vaa) {
        throw new Error("VAA data not found in response");
      }

      // VAA is base64 encoded
      const vaaBytes = Buffer.from(vaaData.data.vaa, "base64");
      console.log(`✅ VAA retrieved: ${vaaBytes.length} bytes`);

      // Parse the VAA into a structured object
      const { deserialize } = require("@wormhole-foundation/sdk-definitions");
      const parsedVaa = deserialize("TokenBridge:Transfer", vaaBytes);
      console.log(`   Parsed VAA for token transfer`);

      // Now redeem on Solana
      console.log("\nRedeeming tokens on Solana...");
      console.log("   Step 1: Creating Associated Token Account (ATA)...");

      const tokenBridge = await solChain.getTokenBridge();
      const connection = new Connection(
        "https://api.devnet.solana.com",
        "confirmed"
      );

      const solanaSigner = {
        chain: () => "Solana",
        address: () => solanaKeypair.publicKey.toBase58(),
        signAndSend: async (txs) => {
          const results = [];
          for (const tx of txs) {
            console.log(`     Processing: ${tx.description}`);

            // Debug: check the structure
            console.log("     TX structure:", {
              hasTransaction: !!tx.transaction,
              hasTransactionTransaction: !!tx.transaction?.transaction,
              transactionType: tx.transaction?.constructor?.name,
            });

            // Get the actual Transaction object
            const { Transaction } = require("@solana/web3.js");
            let transaction;

            if (
              tx.transaction.transaction &&
              tx.transaction.transaction instanceof Transaction
            ) {
              transaction = tx.transaction.transaction;
            } else if (tx.transaction instanceof Transaction) {
              transaction = tx.transaction;
            } else {
              console.log("     Unknown transaction format, skipping...");
              continue;
            }

            // Get recent blockhash
            const { blockhash } = await connection.getLatestBlockhash();
            transaction.recentBlockhash = blockhash;
            transaction.feePayer = solanaKeypair.publicKey;

            // Collect all valid signers
            const signers = [solanaKeypair];
            if (
              tx.transaction.signers &&
              Array.isArray(tx.transaction.signers)
            ) {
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

            try {
              const sig = await connection.sendRawTransaction(
                transaction.serialize(),
                { skipPreflight: false, preflightCommitment: "confirmed" }
              );

              console.log(`     Confirming: ${sig}`);
              await connection.confirmTransaction(sig, "confirmed");
              console.log(`     ✅ Confirmed: ${sig}`);

              results.push({ id: sig });
            } catch (sendError) {
              // Check if already initialized (already claimed)
              if (
                sendError.message &&
                sendError.message.includes("AlreadyInitialized")
              ) {
                console.log(
                  `     This transaction was already claimed (AlreadyInitialized)`
                );
                // Don't throw, just skip this transaction
                continue;
              }
              throw sendError;
            }
          }
          return results;
        },
      };

      // First create the ATA
      try {
        const ataTxIterator = tokenBridge.createAta(
          solanaSigner.address(),
          parsedVaa,
          solanaSigner
        );

        for await (const txid of ataTxIterator) {
          console.log(`   ✅ ATA created: ${txid}`);
        }
      } catch (ataError) {
        console.log(
          `   ATA may already exist or will be created during redeem: ${ataError.message}`
        );
      }

      // Now redeem the tokens
      console.log("   Step 2: Redeeming tokens...");
      const redeemTxIterator = tokenBridge.redeem(
        solanaSigner.address(),
        parsedVaa,
        solanaSigner,
        true // unwrapNative
      );

      console.log("\nProcessing and signing redemption transaction(s)...");

      const txHashes = [];
      for await (const unsignedTx of redeemTxIterator) {
        console.log(`   Processing: ${unsignedTx.description}`);

        // Sign and send the transaction
        const results = await solanaSigner.signAndSend([unsignedTx]);

        if (results && results.length > 0) {
          console.log(`   ✅ Confirmed: ${results[0].id}`);
          txHashes.push(results[0].id);
        }
      }

      console.log("\n🎉 SUCCESS! Tokens claimed on Solana");
      console.log(`   Total transactions: ${txHashes.length}`);
      if (txHashes.length > 0) {
        console.log(
          `   Last TX: https://explorer.solana.com/tx/${
            txHashes[txHashes.length - 1]
          }?cluster=devnet`
        );
      }
      console.log(
        `\n💰 Check your balance at: ${solanaKeypair.publicKey.toBase58()}`
      );

      // Return transaction info for programmatic use
      return {
        success: true,
        solanaTx: txHashes.length > 0 ? txHashes[txHashes.length - 1] : null,
        txHashes: txHashes,
      };
    } catch (vaaError) {
      // Check if this is an "already claimed" error
      if (vaaError.message && vaaError.message.includes("AlreadyInitialized")) {
        console.log("\n✅ This bridge was already claimed!");
        console.log(
          `   Check your balance at: ${solanaKeypair.publicKey.toBase58()}`
        );
        return { success: true, alreadyClaimed: true }; // Return success but indicate already claimed
      }

      console.error("❌ Failed to fetch VAA:", vaaError.message);
      console.error("   Full error:", vaaError);
      console.log(
        "\n💡 The VAA might not be ready yet. Please wait a few minutes and try again."
      );
      console.log(
        "   Or check Wormholescan: https://wormholescan.io/#/tx/" +
          txHash +
          "?network=TESTNET"
      );
      throw vaaError;
    }
  } catch (error) {
    // Check if this is an "already claimed" error
    if (error.message && error.message.includes("AlreadyInitialized")) {
      console.log("\n✅ This bridge was already claimed!");
      return { success: true, alreadyClaimed: true }; // Return success but indicate already claimed
    }

    console.error("\n❌ Error:", error.message);
    throw error;
  }
}

/**
 * Claim a pending bridge using the transaction hash
 */
async function claimPendingBridge(ethereumTxHash, solanaKeypair) {
  return claimTokens(ethereumTxHash);
}

// Export for programmatic use
module.exports = {
  claimTokens,
  claimPendingBridge,
};

// Run it if called directly
if (require.main === module) {
  // Check if tx hash provided as argument
  const txHash = process.argv[2];

  claimTokens(txHash)
    .then(() => {
      console.log("\n✅ Done!");
      process.exit(0);
    })
    .catch((error) => {
      console.error("\nFailed");
      process.exit(1);
    });
}
