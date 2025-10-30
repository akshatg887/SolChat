const twilio = require("twilio");
const { Connection, PublicKey, Keypair } = require("@solana/web3.js");
const { AnchorProvider, Program, web3 } = require("@coral-xyz/anchor");
const fs = require("fs");
const crossChain = require("./crossChainHandler");
require("dotenv").config();

// Twilio Configuration
const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
const client = twilio(accountSid, authToken);
const twilioWhatsAppNumber = process.env.TWILIO_WHATSAPP_NUMBER; // e.g., 'whatsapp:+14155238886'

// Solana Configuration
const SOLANA_RPC = process.env.SOLANA_RPC || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey(
  "GWCKk5zQz2mq8dje4TY65fJ6jWqCAJs2b3K8iTWkB4rk"
);

// Load IDL
const idl = JSON.parse(
  fs.readFileSync("../target/idl/solchat_solana.json", "utf8")
);

// In-memory user database (replace with real database)
const users = new Map();

/**
 * Load existing wallets from files on startup
 */
function loadExistingWallets() {
  const walletsDir = "./wallets";

  // Create directory if it doesn't exist
  if (!fs.existsSync(walletsDir)) {
    fs.mkdirSync(walletsDir, { recursive: true });
    console.log("Created wallets directory");
    return;
  }

  try {
    const files = fs.readdirSync(walletsDir);
    let loadedCount = 0;

    for (const file of files) {
      if (file.endsWith(".json")) {
        try {
          const filePath = `${walletsDir}/${file}`;
          const userData = JSON.parse(fs.readFileSync(filePath, "utf8"));

          // Store in memory
          users.set(userData.phone, {
            publicKey: new PublicKey(userData.publicKey),
            secretKey: userData.secretKey,
            ethereumAddress: userData.ethereumAddress || null,
            ethereumPrivateKey: userData.ethereumPrivateKey || null,
          });

          loadedCount++;
          console.log(`   ✅ Loaded wallet for ${userData.phone}`);
        } catch (error) {
          console.error(`   ❌ Error loading ${file}:`, error.message);
        }
      }
    }

    if (loadedCount > 0) {
      console.log(`📱 Loaded ${loadedCount} existing wallet(s) from disk`);
    } else {
      console.log("No existing wallets found");
    }
  } catch (error) {
    console.error("❌ Error reading wallets directory:", error.message);
  }
}

// Load existing wallets on startup
loadExistingWallets();

/**
 * Parse WhatsApp message commands
 * Supported commands:
 * - REGISTER <phone>
 * - SEND <phone> <amount>
 * - BALANCE [chain] - Shows both balances by default, or specific chain
 * - BRIDGE <amount> <token>
 * - XSEND <phone> <amount> FROM <chain>
 * - ESTIMATE <amount> <token> FROM <chain>
 * - HELP
 */
function parseCommand(message) {
  const parts = message.trim().toUpperCase().split(/\s+/);
  const command = parts[0];

  switch (command) {
    case "REGISTER":
      return { command: "REGISTER", phone: parts[1] };
    case "SEND":
      return {
        command: "SEND",
        toPhone: parts[1],
        amount: parseFloat(parts[2]),
      };
    case "BALANCE":
      return {
        command: "BALANCE",
        chain: parts[1] || "BOTH", // Default to showing both balances
      };
    case "BRIDGE":
      return {
        command: "BRIDGE",
        amount: parseFloat(parts[1]),
        token: parts[2] || "ETH",
      };
    case "HELP":
      return { command: "HELP" };
    default:
      return { command: "UNKNOWN" };
  }
}

/**
 * Send WhatsApp message
 */
async function sendWhatsAppMessage(to, message) {
  try {
    await client.messages.create({
      from: twilioWhatsAppNumber,
      to: `whatsapp:${to}`,
      body: message,
    });
    console.log(`Message sent to ${to}`);
  } catch (error) {
    console.error("Error sending WhatsApp message:", error);
  }
}

/**
 * Handle REGISTER command
 */
async function handleRegister(phoneNumber, connection, program, wallet) {
  try {
    // Check if user already registered
    if (users.has(phoneNumber)) {
      return `✅ Already registered!\nWallet: ${users
        .get(phoneNumber)
        .publicKey.toString()}`;
    }

    // Generate new keypair for user
    const userKeypair = Keypair.generate();

    // Create Ethereum wallet for multi-chain support
    const ethWallet = crossChain.createEthereumWallet();

    // Store user data
    users.set(phoneNumber, {
      publicKey: userKeypair.publicKey,
      secretKey: Array.from(userKeypair.secretKey),
      ethereumAddress: ethWallet.address,
      ethereumPrivateKey: ethWallet.privateKey,
    });

    // Save to file (in production, use secure database)
    const userData = {
      phone: phoneNumber,
      publicKey: userKeypair.publicKey.toString(),
      secretKey: Array.from(userKeypair.secretKey),
      ethereumAddress: ethWallet.address,
      ethereumPrivateKey: ethWallet.privateKey,
    };
    fs.writeFileSync(
      `./wallets/${phoneNumber.replace(/\+/g, "")}.json`,
      JSON.stringify(userData, null, 2)
    );

    // Register on-chain (optional - depends on your program logic)
    // Implement registerPhone function from your Solana program

    return `🎉 Registration Successful!
        
📱 Phone: ${phoneNumber}
� Solana: ${userKeypair.publicKey.toString().substring(0, 8)}...
🔵 Ethereum: ${ethWallet.address.substring(0, 10)}...

Commands:
• BALANCE - Check both Solana & Ethereum balances
• SEND <phone> <amount> - Send SOL
• BRIDGE <amount> <token> - Bridge from Ethereum
• HELP - Show all commands

Keep your phone safe - it's your wallet key!`;
  } catch (error) {
    console.error("Registration error:", error);
    return "❌ Registration failed. Please try again later.";
  }
}

/**
 * Handle SEND command
 */
async function handleSend(fromPhone, toPhone, amount, connection, program) {
  try {
    const sender = users.get(fromPhone);
    if (!sender) {
      return "❌ You are not registered. Send REGISTER <your_phone> first.";
    }

    const recipient = users.get(toPhone);
    if (!recipient) {
      return `❌ Recipient ${toPhone} is not registered.`;
    }

    const senderKeypair = Keypair.fromSecretKey(
      Uint8Array.from(sender.secretKey)
    );

    // Check balance
    const balance = await connection.getBalance(sender.publicKey);
    const lamports = amount * web3.LAMPORTS_PER_SOL;

    if (balance < lamports) {
      return `❌ Insufficient balance. 
Current: ${(balance / web3.LAMPORTS_PER_SOL).toFixed(4)} SOL
Needed: ${amount} SOL`;
    }

    // Create transfer transaction
    const transaction = new web3.Transaction().add(
      web3.SystemProgram.transfer({
        fromPubkey: sender.publicKey,
        toPubkey: recipient.publicKey,
        lamports: lamports,
      })
    );

    // Send transaction
    const signature = await connection.sendTransaction(transaction, [
      senderKeypair,
    ]);

    await connection.confirmTransaction(signature);

    // Notify both parties
    await sendWhatsAppMessage(
      toPhone,
      `💰 You received ${amount} SOL from ${fromPhone}!\n\nTx: ${signature}`
    );

    return `Payment Sent!
        
💸 Amount: ${amount} SOL
👤 To: ${toPhone}
📝 Tx: ${signature.substring(0, 10)}...

View: https://explorer.solana.com/tx/${signature}?cluster=devnet`;
  } catch (error) {
    console.error("Send error:", error);
    return "❌ Transaction failed. Please try again.";
  }
}

/**
 * Handle BALANCE command
 */
async function handleBalance(phoneNumber, connection, chain = "BOTH") {
  try {
    const user = users.get(phoneNumber);
    if (!user) {
      return "❌ You are not registered. Send REGISTER <your_phone> first.";
    }

    if (chain === "BOTH") {
      // Show both Solana and Ethereum balances
      let response = `Wallet Balances\n\n`;

      // Get Solana balance
      const solBalance = await connection.getBalance(user.publicKey);
      const solBalanceFormatted = (solBalance / web3.LAMPORTS_PER_SOL).toFixed(
        4
      );
      const solAddress = user.publicKey.toString();
      const solExplorer = `https://explorer.solana.com/address/${solAddress}?cluster=devnet`;

      response += `🌐 *Solana Balance*\n`;
      response += `💰 ${solBalanceFormatted} SOL\n`;
      response += `🔗 Wallet: ${solExplorer}\n\n`;

      // Get Ethereum balance (if available)
      if (user.ethereumAddress) {
        const ethBalance = await crossChain.getEthereumBalance(
          user.ethereumAddress
        );
        const ethBalanceFormatted = parseFloat(ethBalance).toFixed(6);
        const ethExplorer = `https://sepolia.etherscan.io/address/${user.ethereumAddress}`;

        response += `🔷 *Ethereum Balance*\n`;
        response += `💰 ${ethBalanceFormatted} ETH\n`;
        response += `🔗 Wallet: ${ethExplorer}\n\n`;

        response += `Network: Solana Devnet | Ethereum Sepolia`;
      } else {
        response += `Ethereum Balance\n`;
        response += `No Ethereum wallet found\n`;
        response += `Send REGISTER again to create multi-chain wallet\n\n`;

        response += `Network: Solana Devnet`;
      }

      return response;
    } else if (chain === "ETHEREUM" || chain === "ETH") {
      // Get Ethereum balance
      if (!user.ethereumAddress) {
        return "❌ No Ethereum wallet found. Please re-register to get multi-chain support.";
      }

      const ethBalance = await crossChain.getEthereumBalance(
        user.ethereumAddress
      );

      return `Balance (Ethereum)

Address: ${user.ethereumAddress}
Balance: ${parseFloat(ethBalance).toFixed(6)} ETH

Network: Sepolia Testnet`;
    } else {
      // Get Solana balance (default for SOLANA or other values)
      const balance = await connection.getBalance(user.publicKey);
      const solBalance = (balance / web3.LAMPORTS_PER_SOL).toFixed(4);

      return `Balance (Solana)

Address: ${user.publicKey.toString()}
Balance: ${solBalance} SOL

Network: Devnet
Explorer: https://explorer.solana.com/address/${user.publicKey.toString()}?cluster=devnet`;
    }
  } catch (error) {
    console.error("Balance error:", error);
    return "❌ Could not fetch balance. Please try again.";
  }
}

/**
 * Handle BRIDGE command - Bridge from Ethereum to Solana
 */
async function handleBridge(phoneNumber, amount, token) {
  try {
    const user = users.get(phoneNumber);
    if (!user) {
      return "❌ You are not registered. Send REGISTER <your_phone> first.";
    }

    if (!user.ethereumAddress) {
      return "❌ No Ethereum wallet found. Please re-register to get multi-chain support.";
    }

    if (!user.ethereumPrivateKey) {
      return "❌ Ethereum private key not found. Please re-register to get multi-chain support.";
    }

    // Check if it's USDC - use Bridge to Solana
    if (token.toUpperCase() === "USDC") {
      console.log("Starting USDC Bridge to Solana...");

      // Check for existing pending bridges
      const fs = require("fs");
      const path = require("path");
      const pendingFile = path.join(__dirname, "pending_bridges.json");

      if (fs.existsSync(pendingFile)) {
        try {
          const pending = JSON.parse(fs.readFileSync(pendingFile, "utf-8"));
          const existingBridge = pending.find(
            (p) => p.phone === phoneNumber && p.status === "pending"
          );
          if (existingBridge) {
            return `You already have a pending bridge!

Amount: ${existingBridge.amount} USDC
ETH TX: ${existingBridge.ethereumTx}

Track Progress: https://wormholescan.io/#/tx/${existingBridge.ethereumTx}?network=TESTNET

Please wait for it to complete before starting a new bridge.`;
          }
        } catch (err) {
          console.log("Error checking pending bridges:", err.message);
        }
      }

      // Create progress callback for sending WhatsApp updates
      const sendProgressUpdate = async (message) => {
        try {
          await client.messages.create({
            from: twilioWhatsAppNumber,
            to: `whatsapp:${phoneNumber}`,
            body: message,
          });
          console.log(`   Progress update sent to ${phoneNumber}`);
        } catch (err) {
          console.error(`   Failed to send progress update: ${err.message}`);
        }
      };

      const result = await crossChain.bridgeUSDCToSolana(
        user.ethereumPrivateKey,
        Uint8Array.from(user.secretKey), // Convert array to Uint8Array
        amount.toString(), // Convert to string for ethers.parseUnits()
        sendProgressUpdate, // Pass callback function
        phoneNumber // Pass phone number for duplicate prevention
      );

      if (!result.success) {
        const errorMsg = result.error || "Unknown error occurred";
        const recommendation =
          result.recommendation || "Please check your balance and try again";

        return `❌ Bridge Failed

${errorMsg}

${recommendation}

Wallet: ${user.ethereumAddress}`;
      }

      // Handle pending bridges (VAA not ready yet)
      if (result.pending) {
        return `Bridge Initiated!

Amount: ${amount} USDC
ETH TX: ${result.ethereumTx}

Bridge is processing...

This takes 30-45 minutes on testnet due to VAA generation.
We'll automatically complete the bridge once the VAA is ready!

Track Progress:
${result.wormholescanUrl}

_You'll receive another message when complete._`;
      }

      // For successful bridges, the progress callback already sent the success message
      // No need to send another message
      return null;
    }

    // Execute bridge - pass private keys, not addresses
    const result = await crossChain.bridgeFromEthereum(
      user.ethereumPrivateKey, // Ethereum private key
      user.secretKey, // Solana secret key array
      token,
      amount
    );

    // Handle unsupported bridges gracefully
    if (result.status === "unsupported") {
      return `⚠️ Bridge Not Supported

${result.message}

Alternatives:
${result.supportedAlternatives.map((alt, i) => `${i + 1}. ${alt}`).join("\n")}

What works NOW:
• BRIDGE 1 USDC - REAL cross-chain via Circle CCTP!
• SEND 0.1 SOL +918446688785 - Direct Solana transfers
• BALANCE - Check both SOL & ETH balances
• BALANCE SOLANA - Check only SOL balance
• BALANCE ETHEREUM - Check only ETH balance

USDC bridging is LIVE and working! Get testnet USDC from https://faucet.circle.com/`;
    }

    return `Bridge Initiated

From: Ethereum (${user.ethereumAddress.substring(0, 10)}...)
To: Solana (${user.publicKey.toString().substring(0, 10)}...)
Amount: ${amount} ${token}

${result.message}

Estimated time: ${result.estimatedTime}

Note: This is a demo for Solana Cypherpunk Hackathon 2025.
For real transfers, use SEND command on Solana network.`;
  } catch (error) {
    console.error("Bridge error:", error);
    return "❌ Bridge failed. Please try again.";
  }
}

/**
 * Handle HELP command
 */
function handleHelp() {
  return `SolChat Commands

BASIC COMMANDS:
1. REGISTER <phone>
   Create multi-chain wallet
   Example: REGISTER +1234567890

2. SEND <phone> <amount>
   Send SOL to another user
   Example: SEND +9876543210 0.5

3. BALANCE [chain]
   Check balance on Solana or Ethereum
   Example: BALANCE
   Example: BALANCE ETHEREUM

CROSS-CHAIN:
4. BRIDGE <amount> <token>
   Bridge from Ethereum to Solana
   Example: BRIDGE 0.1 ETH
   Example: BRIDGE 1 USDC (recommended)

5. HELP
   Show this message

Multi-chain wallet - One phone number, Solana + Ethereum!`;
}

/**
 * Main message handler (called from server webhook)
 */
async function handleIncomingMessage(from, message) {
  const connection = new Connection(SOLANA_RPC, "confirmed");

  // Remove 'whatsapp:' prefix and normalize
  let phoneNumber = from.replace("whatsapp:", "").trim();

  // Ensure phone number starts with +
  if (!phoneNumber.startsWith("+")) {
    phoneNumber = "+" + phoneNumber;
  }

  console.log(`Processing message from ${phoneNumber}: ${message}`);

  // Parse command
  const cmd = parseCommand(message);

  let response;

  switch (cmd.command) {
    case "REGISTER":
      response = await handleRegister(
        cmd.phone || phoneNumber,
        connection,
        null,
        null
      );
      break;

    case "SEND":
      response = await handleSend(
        phoneNumber,
        cmd.toPhone,
        cmd.amount,
        connection,
        null
      );
      break;

    case "BALANCE":
      response = await handleBalance(phoneNumber, connection, cmd.chain);
      break;

    case "BRIDGE":
      response = await handleBridge(phoneNumber, cmd.amount, cmd.token);
      break;

    case "HELP":
      response = handleHelp();
      break;

    default:
      response = `❌ Unknown command: ${message}
            
Send HELP for available commands.`;
  }

  // Send response (only if not null)
  if (response !== null) {
    await sendWhatsAppMessage(phoneNumber, response);
  }
}

module.exports = {
  handleIncomingMessage,
  sendWhatsAppMessage,
};
