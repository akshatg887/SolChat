const {
  Connection,
  PublicKey,
  Keypair,
  SystemProgram,
  Transaction,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const { AnchorProvider, Program, web3 } = require("@coral-xyz/anchor");
const crypto = require("crypto");
const bs58 = require("bs58");
require("dotenv").config();

// Configuration
const SOLANA_RPC_URL =
  process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";

// Default program ID (placeholder - update with your deployed program ID)
const DEFAULT_PROGRAM_ID = "11111111111111111111111111111111"; // System Program as placeholder

let PROGRAM_ID;
try {
  PROGRAM_ID = new PublicKey(process.env.PROGRAM_ID || DEFAULT_PROGRAM_ID);
} catch (error) {
  console.error("Invalid PROGRAM_ID in .env file. Using default placeholder.");
  console.error("Please deploy your program and update PROGRAM_ID in .env");
  PROGRAM_ID = new PublicKey(DEFAULT_PROGRAM_ID);
}

// Initialize connection
const connection = new Connection(SOLANA_RPC_URL, "confirmed");

// IDL for the SolChat program
const IDL = {
  version: "0.1.0",
  name: "solchat_solana",
  instructions: [
    {
      name: "initialize",
      accounts: [
        { name: "registry", isMut: true, isSigner: false },
        { name: "authority", isMut: true, isSigner: true },
        { name: "systemProgram", isMut: false, isSigner: false },
      ],
      args: [],
    },
    {
      name: "registerUser",
      accounts: [
        { name: "registry", isMut: true, isSigner: false },
        { name: "phoneEntry", isMut: true, isSigner: false },
        { name: "user", isMut: true, isSigner: true },
        { name: "systemProgram", isMut: false, isSigner: false },
      ],
      args: [{ name: "phoneHash", type: { array: ["u8", 32] } }],
    },
    {
      name: "sendPayment",
      accounts: [
        { name: "phoneEntry", isMut: false, isSigner: false },
        { name: "sender", isMut: true, isSigner: true },
        { name: "recipient", isMut: true, isSigner: false },
        { name: "systemProgram", isMut: false, isSigner: false },
      ],
      args: [
        { name: "phoneHash", type: { array: ["u8", 32] } },
        { name: "amount", type: "u64" },
      ],
    },
  ],
  accounts: [
    {
      name: "Registry",
      type: {
        kind: "struct",
        fields: [
          { name: "authority", type: "publicKey" },
          { name: "entryCount", type: "u64" },
          { name: "bump", type: "u8" },
        ],
      },
    },
    {
      name: "PhoneEntry",
      type: {
        kind: "struct",
        fields: [
          { name: "phoneHash", type: { array: ["u8", 32] } },
          { name: "owner", type: "publicKey" },
          { name: "bump", type: "u8" },
        ],
      },
    },
  ],
  events: [
    {
      name: "UserRegisteredEvent",
      fields: [
        { name: "phoneHash", type: { array: ["u8", 32] }, index: false },
        { name: "owner", type: "publicKey", index: false },
        { name: "timestamp", type: "i64", index: false },
      ],
    },
    {
      name: "PaymentSentEvent",
      fields: [
        { name: "from", type: "publicKey", index: false },
        { name: "to", type: "publicKey", index: false },
        { name: "amount", type: "u64", index: false },
        { name: "timestamp", type: "i64", index: false },
      ],
    },
  ],
  errors: [
    {
      code: 6000,
      name: "PhoneAlreadyRegistered",
      msg: "Phone number already registered",
    },
    { code: 6001, name: "PhoneNotFound", msg: "Phone number not found" },
    { code: 6002, name: "Unauthorized", msg: "Unauthorized access" },
  ],
};

/**
 * Hash phone number to 32-byte array for privacy
 * @param {string} phone - Phone number to hash
 * @returns {Array<number>} - 32-byte hash
 */
function hashPhoneToBytes(phone) {
  const hash = crypto.createHash("sha256").update(phone).digest();
  return Array.from(hash);
}

/**
 * Get the PDA for the registry
 * @returns {Promise<[PublicKey, number]>} - Registry PDA and bump
 */
async function getRegistryPDA() {
  return await PublicKey.findProgramAddress(
    [Buffer.from("registry")],
    PROGRAM_ID
  );
}

/**
 * Get the PDA for a phone entry
 * @param {Array<number>} phoneHash - 32-byte phone hash
 * @returns {Promise<[PublicKey, number]>} - Phone entry PDA and bump
 */
async function getPhoneEntryPDA(phoneHash) {
  return await PublicKey.findProgramAddress(
    [Buffer.from("phone_entry"), Buffer.from(phoneHash)],
    PROGRAM_ID
  );
}

/**
 * Create a keypair from private key
 * @param {string} privateKeyString - Base58 encoded private key or hex string
 * @returns {Keypair} - Solana keypair
 */
function createKeypairFromPrivateKey(privateKeyString) {
  try {
    // Try base58 first (Solana standard)
    const decoded = bs58.decode(privateKeyString);
    return Keypair.fromSecretKey(decoded);
  } catch (e) {
    // Try hex format
    try {
      const hex = privateKeyString.startsWith("0x")
        ? privateKeyString.slice(2)
        : privateKeyString;
      const bytes = Buffer.from(hex, "hex");
      return Keypair.fromSecretKey(bytes);
    } catch (err) {
      throw new Error("Invalid private key format. Use base58 or hex.");
    }
  }
}

/**
 * Initialize the ChatterPay registry (one-time setup)
 * @param {string} privateKeyString - Authority private key
 * @returns {Promise<string>} - Transaction signature
 */
async function initializeRegistry(privateKeyString) {
  const authority = createKeypairFromPrivateKey(privateKeyString);
  const [registryPDA] = await getRegistryPDA();

  const provider = new AnchorProvider(
    connection,
    { publicKey: authority.publicKey },
    { commitment: "confirmed" }
  );

  const program = new Program(IDL, PROGRAM_ID, provider);

  const tx = await program.methods
    .initialize()
    .accounts({
      registry: registryPDA,
      authority: authority.publicKey,
      systemProgram: SystemProgram.programId,
    })
    .signers([authority])
    .rpc();

  await connection.confirmTransaction(tx, "confirmed");
  return tx;
}

/**
 * Register a user's phone number to their wallet
 * @param {string} privateKeyString - User's private key
 * @param {string} phone - Phone number to register
 * @returns {Promise<string>} - Transaction signature
 */
async function registerUser(privateKeyString, phone) {
  const user = createKeypairFromPrivateKey(privateKeyString);
  const phoneHash = hashPhoneToBytes(phone);
  const [registryPDA] = await getRegistryPDA();
  const [phoneEntryPDA] = await getPhoneEntryPDA(phoneHash);

  const provider = new AnchorProvider(
    connection,
    { publicKey: user.publicKey },
    { commitment: "confirmed" }
  );

  const program = new Program(IDL, PROGRAM_ID, provider);

  const tx = await program.methods
    .registerUser(phoneHash)
    .accounts({
      registry: registryPDA,
      phoneEntry: phoneEntryPDA,
      user: user.publicKey,
      systemProgram: SystemProgram.programId,
    })
    .signers([user])
    .rpc();

  await connection.confirmTransaction(tx, "confirmed");
  return tx;
}

/**
 * Send SOL payment to a phone number
 * @param {string} privateKeyString - Sender's private key
 * @param {string} recipientPhone - Recipient's phone number
 * @param {number} amountSol - Amount in SOL
 * @returns {Promise<string>} - Transaction signature
 */
async function sendPayment(privateKeyString, recipientPhone, amountSol) {
  const sender = createKeypairFromPrivateKey(privateKeyString);
  const phoneHash = hashPhoneToBytes(recipientPhone);
  const [phoneEntryPDA] = await getPhoneEntryPDA(phoneHash);

  // Fetch the phone entry to get recipient address
  const phoneEntryData = await connection.getAccountInfo(phoneEntryPDA);
  if (!phoneEntryData) {
    throw new Error("Recipient phone number not registered");
  }

  // Parse the phone entry data to get recipient pubkey
  // Skip discriminator (8 bytes) and phone_hash (32 bytes) to get owner (32 bytes)
  const recipientPubkey = new PublicKey(phoneEntryData.data.slice(40, 72));

  const provider = new AnchorProvider(
    connection,
    { publicKey: sender.publicKey },
    { commitment: "confirmed" }
  );

  const program = new Program(IDL, PROGRAM_ID, provider);

  const lamports = Math.floor(amountSol * LAMPORTS_PER_SOL);

  const tx = await program.methods
    .sendPayment(phoneHash, lamports)
    .accounts({
      phoneEntry: phoneEntryPDA,
      sender: sender.publicKey,
      recipient: recipientPubkey,
      systemProgram: SystemProgram.programId,
    })
    .signers([sender])
    .rpc();

  await connection.confirmTransaction(tx, "confirmed");
  return tx;
}

/**
 * Get user's SOL balance
 * @param {string} address - User's public key or private key
 * @returns {Promise<number>} - Balance in SOL
 */
async function getBalance(address) {
  let pubkey;

  try {
    // Try as public key first
    pubkey = new PublicKey(address);
  } catch {
    // If that fails, treat as private key
    const keypair = createKeypairFromPrivateKey(address);
    pubkey = keypair.publicKey;
  }

  const balance = await connection.getBalance(pubkey);
  return balance / LAMPORTS_PER_SOL;
}

/**
 * Get user address from phone number
 * @param {string} phone - Phone number
 * @returns {Promise<string|null>} - User's public key or null if not found
 */
async function getUserFromPhone(phone) {
  const phoneHash = hashPhoneToBytes(phone);
  const [phoneEntryPDA] = await getPhoneEntryPDA(phoneHash);

  try {
    const phoneEntryData = await connection.getAccountInfo(phoneEntryPDA);
    if (!phoneEntryData) {
      return null;
    }

    // Parse owner from account data
    const recipientPubkey = new PublicKey(phoneEntryData.data.slice(40, 72));
    return recipientPubkey.toString();
  } catch (error) {
    return null;
  }
}

/**
 * Request airdrop for testing (devnet only)
 * @param {string} address - Public key or private key
 * @param {number} amountSol - Amount in SOL
 * @returns {Promise<string>} - Transaction signature
 */
async function requestAirdrop(address, amountSol = 1) {
  let pubkey;

  try {
    pubkey = new PublicKey(address);
  } catch {
    const keypair = createKeypairFromPrivateKey(address);
    pubkey = keypair.publicKey;
  }

  const signature = await connection.requestAirdrop(
    pubkey,
    amountSol * LAMPORTS_PER_SOL
  );

  await connection.confirmTransaction(signature, "confirmed");
  return signature;
}

module.exports = {
  initializeRegistry,
  registerUser,
  sendPayment,
  getBalance,
  getUserFromPhone,
  requestAirdrop,
  hashPhoneToBytes,
  createKeypairFromPrivateKey,
  connection,
  PROGRAM_ID,
};
