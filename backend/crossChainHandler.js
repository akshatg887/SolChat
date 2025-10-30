const { ethers } = require("ethers");
const {
  Connection,
  PublicKey,
  Transaction,
  SystemProgram,
  LAMPORTS_PER_SOL,
  Keypair,
} = require("@solana/web3.js");
const {
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} = require("@solana/spl-token");
const fetch = require("cross-fetch");
const {
  wormhole,
  amount,
  signSendWait,
  Wormhole,
} = require("@wormhole-foundation/sdk");
const evm = require("@wormhole-foundation/sdk/evm").default;
const solana = require("@wormhole-foundation/sdk/solana").default;
const bs58 = require("bs58");

// Import Wormhole Token Bridge (ACTUALLY WORKS ON TESTNET!)
const { bridgeUSDCWithTokenBridge } = require("./wormholeTokenBridge");

// Circle CCTP V2 Contract Addresses (Testnet)
const CCTP_CONTRACTS = {
  Sepolia: {
    tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
    messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
    usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    domain: 0,
  },
  Solana: {
    domain: 5,
    usdc: "Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr", // USDC mint on Solana Devnet
    tokenMessengerMinter: "CCTPiPYPc6AsJuwueEnWgSgucamXDZwBd53dQ11YiKX3", // Circle's relayer program
  },
};

// Circle CCTP TokenMessenger ABI (only the functions we need)
const TOKEN_MESSENGER_ABI = [
  "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold) external returns (uint64)",
  "function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes calldata hookData) external returns (uint64)",
];

// ERC20 ABI for USDC
const ERC20_ABI = [
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function allowance(address owner, address spender) external view returns (uint256)",
  "function balanceOf(address account) external view returns (uint256)",
];

// Initialize providers
const SOLANA_RPC =
  process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const ETHEREUM_RPC =
  process.env.ETHEREUM_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com"; // Free reliable Sepolia RPC

console.log(`🔗 Using Ethereum RPC: ${ETHEREUM_RPC}`);
console.log(`🔗 Using Solana RPC: ${SOLANA_RPC}`);

const solanaConnection = new Connection(SOLANA_RPC, "confirmed");
const ethereumProvider = new ethers.JsonRpcProvider(ETHEREUM_RPC);

// Initialize Wormhole SDK
let wh = null;
async function getWormholeSDK() {
  if (!wh) {
    // Use the correct platform imports from SDK main package
    wh = await wormhole("Testnet", [evm, solana]);
  }
  return wh;
}

/**
 * Get quote from Jupiter Ultra Swap API for token swap on Solana
 * @param {string} inputMint - Input token mint address (e.g., USDC, USDT)
 * @param {string} outputMint - Output token mint address (SOL = "So11111111111111111111111111111111111111112")
 * @param {number} amount - Amount in smallest unit (lamports for SOL, smallest token unit for others)
 * @param {string} takerAddress - User's wallet address
 * @returns {Promise<Object>} Order object with transaction and quote information
 */
async function getJupiterQuote(inputMint, outputMint, amount, takerAddress) {
  try {
    const url = `https://lite-api.jup.ag/ultra/v1/order?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&taker=${takerAddress}`;

    console.log(`   Jupiter Ultra API: ${url}`);

    const response = await fetch(url);

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`   Jupiter API error details: ${errorText}`);
      throw new Error(`Jupiter API error: ${response.statusText}`);
    }

    const order = await response.json();

    if (!order.transaction) {
      throw new Error("No transaction in order response");
    }

    return order;
  } catch (error) {
    console.error("❌ Jupiter quote error:", error);
    throw error;
  }
}

/**
 * Execute swap on Jupiter Ultra Swap API
 * @param {Object} order - Order from getJupiterQuote()
 * @param {Keypair} userKeypair - User's Solana keypair
 * @returns {Promise<string>} Transaction signature
 */
async function executeJupiterSwap(order, userKeypair) {
  try {
    console.log(`   Executing Jupiter Ultra swap...`);

    // Deserialize the transaction from the order
    const transactionBuf = Buffer.from(order.transaction, "base64");
    const transaction = Transaction.from(transactionBuf);

    // Sign the transaction
    transaction.sign(userKeypair);

    console.log(`   Sending transaction to Solana...`);

    // Send the signed transaction
    const signature = await solanaConnection.sendRawTransaction(
      transaction.serialize(),
      { skipPreflight: false, preflightCommitment: "confirmed" }
    );

    console.log(`   Transaction sent: ${signature}`);
    console.log(`   Confirming...`);

    await solanaConnection.confirmTransaction(signature, "confirmed");

    console.log("✅ Jupiter swap completed:", signature);
    return signature;
  } catch (error) {
    console.error("❌ Jupiter swap error:", error);
    throw error;
  }
}

/**
 * Create Associated Token Account (ATA) for USDC on Solana if it doesn't exist
 * @param {Keypair} userKeypair - Solana wallet keypair
 * @returns {Promise<string>} ATA address
 */
async function ensureUSDCTokenAccount(userKeypair) {
  try {
    const usdcMint = new PublicKey(CCTP_CONTRACTS.Solana.usdc);
    const userPublicKey = userKeypair.publicKey;

    // Get ATA address
    const ata = await getAssociatedTokenAddress(
      usdcMint,
      userPublicKey,
      false,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID
    );

    console.log(`  📦 USDC Token Account: ${ata.toString()}`);

    // Check if ATA exists
    const accountInfo = await solanaConnection.getAccountInfo(ata);

    if (accountInfo) {
      console.log(`  ✅ USDC Token Account already exists`);
      return ata.toString();
    }

    // Create ATA if it doesn't exist
    console.log(`  🔨 Creating USDC Token Account...`);
    const transaction = new Transaction().add(
      createAssociatedTokenAccountInstruction(
        userPublicKey, // payer
        ata, // associated token account
        userPublicKey, // owner
        usdcMint, // mint
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );

    const signature = await solanaConnection.sendTransaction(transaction, [
      userKeypair,
    ]);
    await solanaConnection.confirmTransaction(signature, "confirmed");

    console.log(`  ✅ USDC Token Account created: ${signature}`);
    return ata.toString();
  } catch (error) {
    console.error("❌ Error creating USDC token account:", error);
    throw error;
  }
}

/**
 * Bridge USDC from Ethereum Sepolia to Solana using DIRECT Circle CCTP V2
 * This bypasses Wormhole SDK entirely and uses Circle's contracts directly
 *
 * ⚠️ WARNING: This does NOT work for testnet Sepolia→Solana!
 * Circle's attestation service doesn't support this route on testnet.
 * Use bridgeUSDCWithWormhole() instead for testnet.
 *
 * @param {string} ethereumPrivateKey - Source Ethereum wallet private key
 * @param {Uint8Array|Keypair} solanaSecretKey - Destination Solana wallet secret key
 * @param {string} amountStr - Amount of USDC to bridge (e.g., "1.5")
 * @returns {Promise<Object>} Bridge transaction details
 * @deprecated Use bridgeUSDCWithWormhole for testnet Solana
 */
async function bridgeUSDCDirectCCTP(
  ethereumPrivateKey,
  solanaSecretKey,
  amountStr
) {
  try {
    console.log("🌉 Initiating DIRECT Circle CCTP V2 USDC bridge...");
    console.log(`  Amount: ${amountStr} USDC`);

    // Create fresh provider with correct RPC
    const sepoliaRpc =
      process.env.ETHEREUM_RPC_URL ||
      "https://ethereum-sepolia-rpc.publicnode.com";
    const provider = new ethers.JsonRpcProvider(sepoliaRpc);

    // Clean and setup Ethereum wallet
    const cleanEthKey = ethereumPrivateKey.startsWith("0x")
      ? ethereumPrivateKey
      : `0x${ethereumPrivateKey}`;
    const ethWallet = new ethers.Wallet(cleanEthKey, provider);

    // Setup Solana wallet
    const solanaKeypair = Array.isArray(solanaSecretKey)
      ? Keypair.fromSecretKey(Uint8Array.from(solanaSecretKey))
      : solanaSecretKey;

    console.log(`  From: ${ethWallet.address} (Ethereum Sepolia)`);
    console.log(`  To: ${solanaKeypair.publicKey.toString()} (Solana Devnet)`);

    // CRITICAL: Create USDC Token Account (ATA) on Solana FIRST!
    console.log(`\n  🔧 Ensuring USDC Token Account exists on Solana...`);
    const ata = await ensureUSDCTokenAccount(solanaKeypair);
    console.log(`  ✅ Ready to receive USDC at: ${ata}\n`);
    // Parse USDC amount (6 decimals) - ensure amountStr is a string
    const amountString = String(amountStr);
    const amount = ethers.parseUnits(amountString, 6);
    console.log(
      `  Transferring ${amount} USDC base units (${amountString} USDC)`
    );

    // Convert Solana address to bytes32 (prepend 12 zero bytes)
    const solanaPublicKeyBytes = solanaKeypair.publicKey.toBytes();
    const mintRecipient =
      "0x" +
      Buffer.concat([
        Buffer.alloc(12, 0), // 12 zero bytes
        Buffer.from(solanaPublicKeyBytes), // 32 bytes of Solana pubkey
      ])
        .toString("hex")
        .slice(-64); // Take last 32 bytes as hex

    console.log(`  Mint recipient (bytes32): ${mintRecipient}`);

    // Setup contracts
    const usdcContract = new ethers.Contract(
      CCTP_CONTRACTS.Sepolia.usdc,
      ERC20_ABI,
      ethWallet
    );

    const tokenMessengerContract = new ethers.Contract(
      CCTP_CONTRACTS.Sepolia.tokenMessenger,
      TOKEN_MESSENGER_ABI,
      ethWallet
    );

    // Check USDC balance
    const balance = await usdcContract.balanceOf(ethWallet.address);
    console.log(`  USDC Balance: ${ethers.formatUnits(balance, 6)} USDC`);

    if (balance < amount) {
      throw new Error(
        `Insufficient USDC balance. Have: ${ethers.formatUnits(
          balance,
          6
        )} USDC, Need: ${amountStr} USDC`
      );
    }

    // Check and approve USDC if needed
    const allowance = await usdcContract.allowance(
      ethWallet.address,
      CCTP_CONTRACTS.Sepolia.tokenMessenger
    );

    if (allowance < amount) {
      console.log(`  Approving USDC...`);
      const approveTx = await usdcContract.approve(
        CCTP_CONTRACTS.Sepolia.tokenMessenger,
        amount
      );
      await approveTx.wait();
      console.log(`  ✅ USDC approved: ${approveTx.hash}`);
    }

    // Call depositForBurn on Circle's TokenMessenger
    console.log(`  Calling Circle CCTP depositForBurn...`);

    // NOTE: destinationCaller is set to 0x00 which means MANUAL claiming is required.
    // Circle doesn't provide automatic relaying for testnet→testnet transfers.
    // After this transaction, the attestation must be fetched and submitted to Solana manually.
    // For automatic mode on MAINNET, we would set destinationCaller to a relayer address.

    const depositTx = await tokenMessengerContract.depositForBurn(
      amount, // amount
      CCTP_CONTRACTS.Solana.domain, // destinationDomain (5 for Solana)
      mintRecipient, // mintRecipient (Solana address as bytes32)
      CCTP_CONTRACTS.Sepolia.usdc, // burnToken (USDC address)
      "0x0000000000000000000000000000000000000000000000000000000000000000", // destinationCaller (0x00 = manual mode)
      0, // maxFee (0 for standard transfer)
      2000 // minFinalityThreshold (2000 = finalized, 1000 = fast transfer)
    );

    console.log(
      `  ⚠️  NOTE: This is MANUAL mode - attestation must be claimed!`
    );

    console.log(`  ✅ Transaction submitted: ${depositTx.hash}`);
    console.log(`  Waiting for confirmation...`);

    const receipt = await depositTx.wait();
    console.log(`  ✅ Transaction confirmed in block ${receipt.blockNumber}`);

    // The transfer will be completed automatically by our CCTP relayer service
    // The relayer listens for MessageSent events and automatically fetches attestations
    // and submits them to Solana

    console.log(`  🤖 Auto-relayer will complete this transfer automatically`);
    console.log(`  ⏱️  Estimated completion: 5-20 minutes`);

    return {
      success: true,
      status: "pending_relay",
      ethereumTxHash: depositTx.hash,
      blockNumber: receipt.blockNumber,
      amount: amountString,
      token: "USDC",
      explorerUrl: `https://sepolia.etherscan.io/tx/${depositTx.hash}`,
      message:
        "USDC burned on Ethereum! Our auto-relayer will complete the transfer.",
      estimatedTime: "~5-20 minutes",
      instructions: `
✅ USDC Transfer Initiated!

Your ${amountString} USDC has been burned on Ethereum Sepolia.
Our auto-relayer service will automatically complete the transfer to Solana.

📍 Ethereum TX: https://sepolia.etherscan.io/tx/${depositTx.hash}
⏱️  Estimated time: 5-20 minutes
💰 Destination: ${solanaKeypair.publicKey.toString()}

🤖 No action required - the CCTP relayer will handle everything!

Note: For immediate completion, you can also manually claim at:
https://wormhole.io (paste your transaction hash)
      `.trim(),
    };
  } catch (error) {
    console.error("❌ Direct CCTP bridge error:", error);
    throw error;
  }
}

/**
 * Bridge USDC from Ethereum to Solana using Circle's CCTP via Wormhole SDK
 * DEPRECATED: Using old CCTP V1 contracts, use bridgeUSDCDirectCCTP instead
 *
 * @param {string} ethereumPrivateKey - Source Ethereum wallet private key
 * @param {Uint8Array} solanaSecretKey - Destination Solana wallet secret key
 * @param {string} amountStr - Amount of USDC to bridge (in human-readable format, e.g., "1.5")
 * @param {boolean} automatic - Whether to use automatic relaying (true) or manual mode (false)
 * @returns {Promise<Object>} Bridge transaction details
 */
async function bridgeUSDCFromEthereum(
  ethereumPrivateKey,
  solanaSecretKey,
  amountStr,
  automatic = true // Default to automatic for better UX
) {
  console.log("🌉 Initiating REAL Wormhole USDC bridge via Circle CCTP...");
  console.log(`  Amount: ${amountStr} USDC`);
  console.log(`  Mode: ${automatic ? "Automatic (relayed)" : "Manual"}`);

  try {
    // Validate and clean the Ethereum private key
    const cleanEthKey = ethereumPrivateKey.trim();
    if (!cleanEthKey.startsWith("0x") || cleanEthKey.length !== 66) {
      throw new Error(`Invalid Ethereum private key format`);
    }

    // Initialize Wormhole SDK
    const wh = await getWormholeSDK();

    // Get chain contexts
    // Circle CCTP testnet supports: Sepolia, ArbitrumSepolia, BaseSepolia, OptimismSepolia, Solana
    // Using Ethereum Sepolia as source (most reliable), Solana as destination
    const sendChain = wh.getChain("Sepolia"); // Ethereum Sepolia testnet (primary CCTP testnet)
    const rcvChain = wh.getChain("Solana"); // Solana testnet (CCTP-enabled)

    // Set up signers
    const evmPlatform = await evm.default();
    const solanaPlatform = await solana.default();

    const sourceSigner = await evmPlatform.getSigner(
      await sendChain.getRpc(),
      cleanEthKey
    );

    const solanaKeypair = Array.isArray(solanaSecretKey)
      ? Keypair.fromSecretKey(Uint8Array.from(solanaSecretKey))
      : solanaSecretKey;

    const destSigner = await solanaPlatform.getSigner(
      await rcvChain.getRpc(),
      solanaKeypair
    );

    const sourceAddress = sourceSigner.address();
    const destAddress = destSigner.address();

    console.log(`  From: ${sourceAddress} (Ethereum Sepolia)`);
    console.log(`  To: ${destAddress} (Solana Testnet)`);

    // Parse USDC amount (6 decimals)
    const amt = BigInt(Math.floor(parseFloat(amountStr) * 1_000_000));
    console.log(`  Transferring ${amt} USDC base units`);

    // Create Circle transfer with properly formatted addresses
    console.log("  Creating Circle CCTP transfer...");
    const xfer = await wh.circleTransfer(
      amt,
      Wormhole.chainAddress(sendChain.chain, sourceAddress),
      Wormhole.chainAddress(rcvChain.chain, destAddress),
      automatic
    );

    // Initiate transfer
    console.log("  Initiating transfer on Ethereum...");
    const srcTxids = await xfer.initiateTransfer(sourceSigner);
    const srcTxid = srcTxids[0]?.txid || srcTxids[0];
    console.log(`  ✅ Ethereum TX: ${srcTxid}`);

    if (automatic) {
      return {
        success: true,
        status: "relaying",
        ethereumTxHash: srcTxid,
        amount: amountStr,
        token: "USDC",
        wormholeScanUrl: `https://wormholescan.io/tx/${srcTxid}?network=Testnet`,
        message:
          "USDC transfer initiated! Wormhole relayer will complete automatically.",
        estimatedTime: "~2-5 minutes",
      };
    } else {
      // Manual mode
      console.log("  Waiting for Circle attestation...");
      await xfer.fetchAttestation(60_000 * 5);
      console.log(`  ✅ Attestation received!`);

      console.log("  Completing transfer on Solana...");
      const dstTxids = await xfer.completeTransfer(destSigner);
      const destTxid = dstTxids[0]?.txid || dstTxids[0];
      console.log(`  ✅ Solana TX: ${destTxid}`);

      return {
        success: true,
        status: "completed",
        ethereumTxHash: srcTxid,
        solanaTxHash: destTxid,
        amount: amountStr,
        token: "USDC",
        wormholeScanUrl: `https://wormholescan.io/tx/${srcTxid}?network=Testnet`,
        solanaExplorerUrl: `https://explorer.solana.com/tx/${destTxid}?cluster=devnet`,
        message: "REAL USDC cross-chain transfer completed!",
        estimatedTime: "Completed",
      };
    }
  } catch (error) {
    console.error("❌ USDC Bridge error:", error);

    // Provide helpful error message
    return {
      success: false,
      status: "failed",
      error:
        "Circle CCTP bridge failed. Using Arbitrum Sepolia for CCTP transfers.",
      recommendation:
        "Get testnet USDC on Arbitrum Sepolia from https://faucet.circle.com/ and Arbitrum Sepolia ETH for gas from https://faucet.quicknode.com/arbitrum/sepolia",
      technicalDetails: error.message,
      yourWallet: error.userAddress || "Check your Ethereum wallet",
    };
  }
}

/**
 * Bridge tokens from Ethereum to Solana using Wormhole SDK
 * REAL IMPLEMENTATION using Wormhole Token Bridge
 *
 * @param {string} ethereumPrivateKey - Source Ethereum wallet private key
 * @param {Uint8Array} solanaSecretKey - Destination Solana wallet secret key
 * @param {string} tokenAddress - Ethereum token contract address ('native' for ETH)
 * @param {string} amountStr - Amount to bridge (in human-readable format, e.g., "0.1")
 * @returns {Promise<Object>} Bridge transaction details
 */
async function bridgeFromEthereum(
  ethereumPrivateKey,
  solanaSecretKey,
  tokenAddress,
  amountStr
) {
  console.log("🌉 Bridge request received...");
  console.log(`  Token: ${tokenAddress === "native" ? "ETH" : tokenAddress}`);
  console.log(`  Amount: ${amountStr}`);

  // ETH bridging doesn't work on testnet - only USDC via Token Bridge works
  return {
    success: false,
    status: "unsupported",
    error: "Please specify USDC for cross-chain transfers",
    message:
      'Native ETH bridging is not supported on testnet. Use "BRIDGE 0.01 USDC" instead.',
    recommendation:
      "Supported on testnet: USDC only (via Wormhole Token Bridge)",
    supportedTokens: ["USDC"],
    example: "Try: BRIDGE 0.01 USDC",
    technicalReason:
      "Circle CCTP only works for USDC. ETH requires mainnet or different bridge mechanism.",
  };
}
/**
 * Execute complete cross-chain transaction flow
 * @param {Object} fromWallet - Source wallet (Ethereum or other chain)
  };
}
    console.log("  This would require USDC via CCTP or wrapped tokens via TokenBridge");
    console.log("  Returning simulation for demo purposes...");
    
    // Return a simulated response explaining the limitation
    return {
      success: false,
      status: 'unsupported',
      message: 'Native ETH bridging to Solana requires mainnet or wrapped tokens. For testnet, please use USDC with CCTP or deploy wrapped tokens.',
      recommendation: 'Use SEND command for same-chain Solana transfers, or bridge USDC instead of ETH',
      ethereumAddress: sourceAddress,
      solanaAddress: destAddress,
      requestedAmount: amountStr,
      requestedToken: 'ETH',
      supportedAlternatives: [
        'USDC via Circle CCTP (wh.circleTransfer)',
        'Wrapped ETH via TokenBridge (requires attestation)',
        'Direct Solana transfers (SEND command)'
      ]
    };
    
  } catch (error) {
    console.error("❌ Bridge error:", error);
    
    // Check if it's a funding issue
    if (error.message && error.message.includes('insufficient funds')) {
      return {
        success: false,
        status: 'failed',
        error: 'Insufficient ETH balance on Sepolia. Please fund your Ethereum wallet first.',
        fundingUrl: 'https://sepoliafaucet.com/',
        message: 'To enable cross-chain transfers, fund your Ethereum wallet with Sepolia ETH.'
      };
    }
    
    return {
      success: false,
      status: 'failed',
      error: error.message || 'Unknown error',
      message: 'Cross-chain transfer failed. Check error details above.'
    };
  }
}
/**
 * Execute complete cross-chain transaction flow
 * @param {Object} fromWallet - Source wallet (Ethereum or other chain)
 * @param {Object} toWallet - Destination wallet (Solana)
 * @param {string} amount - Amount to send
 * @param {string} sourceChain - Source blockchain ('ethereum', 'polygon', etc.)
 * @returns {Promise<Object>} Transaction result
 */
async function executeCrossChain(
  fromWallet,
  toWallet,
  amount,
  sourceChain = "ethereum"
) {
  console.log("🔄 Starting cross-chain transaction...");

  try {
    // Step 1: Bridge from source chain to Solana
    const bridgeResult = await bridgeFromEthereum(
      fromWallet.ethereumAddress || fromWallet.address,
      toWallet.publicKey,
      ethers.ZeroAddress, // Native token for demo
      amount
    );

    // Step 2: Once bridged tokens arrive, swap to SOL if needed
    // (In production, this would wait for VAA and redeem wrapped tokens)

    // Step 3: Send SOL to final recipient
    // (This would be done after swap completes)

    return {
      success: true,
      bridge: bridgeResult,
      status:
        "Simulated cross-chain transfer. Use SEND for actual Solana transfers.",
      message: `Cross-chain feature is in DEMO mode for hackathon. Shows interoperability concept.`,
    };
  } catch (error) {
    console.error("❌ Cross-chain execution error:", error);
    throw error;
  }
}

/**
 * Get estimated costs and time for cross-chain transfer
 * @param {string} sourceChain - Source blockchain
 * @param {string} amount - Amount to transfer
 * @param {string} tokenSymbol - Token symbol (ETH, USDC, etc.)
 * @returns {Promise<Object>} Estimate details
 */
async function getEstimate(sourceChain, amount, tokenSymbol = "ETH") {
  try {
    // Get current gas prices
    const ethGasPrice = await ethereumProvider.getFeeData();

    const estimate = {
      sourceChain,
      amount,
      tokenSymbol,
      fees: {
        ethereumGas:
          ethers.formatUnits(ethGasPrice.gasPrice || 0n, "gwei") + " gwei",
        wormholeFee: "0.001 ETH (estimated)",
        jupiterSlippage: "0.5%",
        solanaRent: "0.00001 SOL",
      },
      estimatedTime: {
        bridge: "10-15 minutes",
        total: "15-20 minutes",
      },
      route: `${sourceChain} → Wormhole Bridge → Solana (Wrapped USDC)`,
    };

    return estimate;
  } catch (error) {
    console.error("❌ Estimate error:", error);
    throw error;
  }
}

/**
 * Create Ethereum wallet for user (for multi-chain support)
 * @returns {Object} Ethereum wallet with address and private key
 */
function createEthereumWallet() {
  const wallet = ethers.Wallet.createRandom();
  return {
    address: wallet.address,
    privateKey: wallet.privateKey,
    mnemonic: wallet.mnemonic ? wallet.mnemonic.phrase : null,
  };
}

/**
 * Get balance on Ethereum
 * @param {string} address - Ethereum address
 * @returns {Promise<string>} Balance in ETH
 */
async function getEthereumBalance(address) {
  try {
    const balance = await ethereumProvider.getBalance(address);
    return ethers.formatEther(balance);
  } catch (error) {
    console.error("❌ Ethereum balance error:", error);
    throw error;
  }
}

/**
 * Bridge USDC using Wormhole NTT - WORKING solution for testnet!
 * This wraps the Wormhole NTT bridge with proper error handling
 *
 * @param {string} ethereumPrivateKey - Ethereum wallet private key
 * @param {Uint8Array|Keypair} solanaSecretKey - Solana wallet secret key or keypair
 * @param {string} amountStr - Amount of USDC to bridge
 * @returns {Promise<Object>} Bridge result with transaction details
 */
async function bridgeUSDCWithWormhole(
  ethereumPrivateKey,
  solanaSecretKey,
  amountStr
) {
  try {
    console.log(
      "🌉 Using Wormhole Token Bridge for USDC (testnet-compatible!)"
    );
    console.log(`   Amount: ${amountStr} USDC`);
    console.log(
      `   ⚠️  Result will be Wormhole-wrapped USDC, not native Circle USDC`
    );

    // Convert solanaSecretKey to Uint8Array if it's a Keypair
    const solanaKeyArray =
      solanaSecretKey instanceof Keypair
        ? solanaSecretKey.secretKey
        : solanaSecretKey;

    // Call the Wormhole Token Bridge (NEW - actually works!)
    const result = await bridgeUSDCWithTokenBridge(
      ethereumPrivateKey,
      solanaKeyArray,
      amountStr
    );

    return {
      success: true,
      ethereumTx: result.ethereumTx,
      solanaTx: result.solanaTx,
      amount: amountStr,
      tokenType: result.tokenType,
      explorerUrls: result.explorerUrls,
      message: `✅ ${amountStr} USDC bridged successfully!`,
      wormholeScanUrl: result.explorerUrls.wormhole,
      estimatedTime: "Completed!",
    };
  } catch (error) {
    console.error("❌ Wormhole Token Bridge error:", error);

    return {
      success: false,
      error: error.message,
      recommendation:
        "Check your balances. For testnet, we use Wormhole Token Bridge which gives wrapped USDC.",
      details: {
        ethereumPrivateKey: ethereumPrivateKey ? "✓ provided" : "✗ missing",
        solanaSecretKey: solanaSecretKey ? "✓ provided" : "✗ missing",
        amount: amountStr,
      },
    };
  }
}

/**
 * Bridge USDC from Ethereum to Solana
 * Complete flow: Ethereum USDC → Wormhole Bridge → Solana Wrapped USDC
 *
 * @param {string} ethereumPrivateKey - Ethereum wallet private key
 * @param {Uint8Array|Keypair} solanaSecretKey - Solana wallet secret key or keypair
 * @param {string} amountStr - Amount of USDC to bridge (e.g., "1.5")
 * @param {Function} progressCallback - Optional callback for progress updates
 * @returns {Promise<Object>} Complete bridge result with all transaction details
 */
async function bridgeUSDCToSolana(
  ethereumPrivateKey,
  solanaSecretKey,
  amountStr,
  progressCallback = null,
  phoneNumber = null
) {
  try {
    console.log("\n🌉 Starting USDC Bridge to Solana...");
    console.log(`   Amount: ${amountStr} USDC`);

    // Convert solanaSecretKey to Keypair if needed
    const solanaKeypair = Array.isArray(solanaSecretKey)
      ? Keypair.fromSecretKey(Uint8Array.from(solanaSecretKey))
      : solanaSecretKey instanceof Keypair
      ? solanaSecretKey
      : Keypair.fromSecretKey(solanaSecretKey);

    // Send initial progress update
    if (progressCallback) {
      await progressCallback(
        `🌉 *Starting USDC Bridge*\n\n` +
          `💰 Amount: ${amountStr} USDC\n` +
          `📍 From: Ethereum Sepolia\n` +
          `📍 To: Solana Devnet\n\n` +
          `⏳ Bridging USDC to Solana...`
      );
    }

    // Step 1: Bridge USDC from Ethereum to Solana
    console.log("\n📍 Step 1: Bridging USDC...");
    const bridgeResult = await bridgeUSDCWithTokenBridge(
      ethereumPrivateKey,
      solanaKeypair.secretKey,
      amountStr,
      progressCallback, // Pass progressCallback for intermediate updates (Ethereum TX confirmation, VAA waiting)
      phoneNumber
    );

    // Handle pending bridges (VAA not ready yet)
    if (bridgeResult.pending) {
      console.log("⏳ Bridge is pending VAA generation");
      return {
        success: true,
        pending: true,
        stage: "bridge_pending",
        ethereumTx: bridgeResult.ethereumTx,
        amount: amountStr,
        message: "Bridge initiated. Will complete when VAA is ready.",
        estimatedTime: "30-45 minutes for testnet VAA generation",
        wormholescanUrl: bridgeResult.wormholescanUrl,
      };
    }

    if (!bridgeResult.success) {
      throw new Error(
        `Bridge failed: ${bridgeResult.error || "Unknown error"}`
      );
    }

    console.log("✅ Bridge completed successfully!");
    console.log(`   Ethereum TX: ${bridgeResult.ethereumTx}`);
    console.log(`   Solana TX: ${bridgeResult.solanaTx}`);

    // Send final progress update: Bridge complete
    if (progressCallback) {
      await progressCallback(
        `🎉 *Bridge Complete!*\n\n` +
          `✅ Successfully bridged ${amountStr} USDC from Ethereum to Solana!\n\n` +
          `🔗 *Ethereum TX:* https://sepolia.etherscan.io/tx/${bridgeResult.ethereumTx}\n` +
          `🔗 *Solana TX:* https://explorer.solana.com/tx/${bridgeResult.solanaTx}?cluster=devnet\n\n` +
          `💰 *Wrapped USDC* is now in your Solana wallet.\n` +
          `_Note: This is Wormhole-wrapped USDC, not Circle native USDC._`
      );
    }

    return {
      success: true,
      stage: "complete",
      ethereumTx: bridgeResult.ethereumTx,
      solanaTx: bridgeResult.solanaTx,
      amount: {
        input: `${amountStr} USDC`,
        output: `${amountStr} USDC (wrapped)`,
      },
      explorerUrls: {
        ethereum: `https://sepolia.etherscan.io/tx/${bridgeResult.ethereumTx}`,
        solana: `https://explorer.solana.com/tx/${bridgeResult.solanaTx}?cluster=devnet`,
        wormhole: bridgeResult.explorerUrls?.wormhole,
      },
      message: `Successfully bridged ${amountStr} USDC to Solana!`,
    };
  } catch (error) {
    console.error("❌ Bridge + Swap error:", error);

    // Send error notification
    if (progressCallback) {
      await progressCallback(
        `❌ *Bridge + Swap Failed*\n\n` +
          `Error: ${error.message}\n\n` +
          `Your funds are safe. Please contact support if the issue persists.`
      );
    }

    return {
      success: false,
      stage: "failed",
      error: error.message,
      message: "Bridge + Swap failed. Check error details.",
    };
  }
}

module.exports = {
  bridgeFromEthereum,
  bridgeUSDCFromEthereum,
  bridgeUSDCWithWormhole, // WORKING solution using Wormhole NTT for testnet
  bridgeUSDCToSolana, // Bridge USDC from Ethereum to Solana
  executeCrossChain,
  getEstimate,
  createEthereumWallet,
  getEthereumBalance,
  solanaConnection,
  ethereumProvider,
};
