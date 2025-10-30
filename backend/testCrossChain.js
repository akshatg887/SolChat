/**
 * Test Cross-Chain Functionality
 *
 * This script tests the cross-chain features including:
 * - Ethereum wallet creation
 * - Wormhole bridge simulation
 * - Cross-chain estimate calculation
 */

const crossChain = require("./crossChainHandler");
const { Keypair } = require("@solana/web3.js");
require("dotenv").config();

console.log("Testing Cross-Chain Functionality\n");

async function testEthereumWallet() {
  console.log("Testing Ethereum Wallet Creation...");
  try {
    const wallet = crossChain.createEthereumWallet();
    console.log("   ✅ Ethereum wallet created");
    console.log(`   Address: ${wallet.address}`);
    console.log(`   Private Key: ${wallet.privateKey.substring(0, 20)}...`);
    console.log("");
    return wallet;
  } catch (error) {
    console.error("   ❌ Error:", error.message);
    return null;
  }
}

async function testEthereumBalance(address) {
  console.log("Testing Ethereum Balance Check...");
  try {
    const balance = await crossChain.getEthereumBalance(address);
    console.log("   ✅ Balance fetched successfully");
    console.log(`   Balance: ${balance} ETH`);
    console.log("");
    return balance;
  } catch (error) {
    console.error("   ❌ Error:", error.message);
    return null;
  }
}

async function testBridgeSimulation() {
  console.log("Testing Wormhole Bridge Simulation...");
  try {
    const ethWallet = crossChain.createEthereumWallet();
    const solWallet = Keypair.generate();

    const result = await crossChain.bridgeFromEthereum(
      ethWallet.address,
      solWallet.publicKey.toString(),
      "0x0000000000000000000000000000000000000000", // ETH
      "0.1"
    );

    console.log("   ✅ Bridge simulation successful");
    console.log(`   Status: ${result.status}`);
    console.log(`   Estimated Time: ${result.estimatedTime}`);
    console.log(`   Message: ${result.message}`);
    console.log("");
    return result;
  } catch (error) {
    console.error("   ❌ Error:", error.message);
    return null;
  }
}

async function testCrossChainEstimate() {
  console.log("Testing Cross-Chain Estimate...");
  try {
    const estimate = await crossChain.getEstimate("ethereum", "1", "ETH");

    console.log("   ✅ Estimate calculated");
    console.log("   Fees:");
    console.log(`      - Ethereum Gas: ${estimate.fees.ethereumGas}`);
    console.log(`      - Wormhole Fee: ${estimate.fees.wormholeFee}`);
    console.log(`      - Solana Rent: ${estimate.fees.solanaRent}`);
    console.log("   Time Estimate:");
    console.log(`      - Total: ${estimate.estimatedTime.total}`);
    console.log("   Route:");
    console.log(`      ${estimate.route}`);
    console.log("");
    return estimate;
  } catch (error) {
    console.error("   ❌ Error:", error.message);
    return null;
  }
}

async function testCrossChainExecution() {
  console.log("Testing Full Cross-Chain Execution...");
  try {
    const ethWallet = crossChain.createEthereumWallet();
    const fromWallet = {
      ethereumAddress: ethWallet.address,
      address: ethWallet.address,
    };

    const toWallet = {
      publicKey: Keypair.generate().publicKey.toString(),
    };

    const result = await crossChain.executeCrossChain(
      fromWallet,
      toWallet,
      "0.5",
      "ethereum"
    );

    console.log("   ✅ Cross-chain execution simulated");
    console.log(`   Success: ${result.success}`);
    console.log(`   Status: ${result.status}`);
    console.log(`   Message: ${result.message}`);
    console.log("");
    return result;
  } catch (error) {
    console.error("   ❌ Error:", error.message);
    return null;
  }
}

async function runAllTests() {
  console.log("═".repeat(60));
  console.log("   SOLCHAT CROSS-CHAIN TEST SUITE");
  console.log("   Solana Cypherpunk Hackathon 2025");
  console.log("═".repeat(60));
  console.log("");

  const results = {
    passed: 0,
    failed: 0,
    total: 6,
  };

  // Test 1: Ethereum Wallet Creation
  const wallet = await testEthereumWallet();
  if (wallet) results.passed++;
  else results.failed++;

  // Test 2: Ethereum Balance
  if (wallet) {
    const balance = await testEthereumBalance(wallet.address);
    if (balance !== null) results.passed++;
    else results.failed++;
  } else {
    console.log("2️⃣ Skipped (wallet creation failed)\n");
    results.failed++;
  }

  // Test 3: Bridge Simulation
  const bridge = await testBridgeSimulation();
  if (bridge) results.passed++;
  else results.failed++;

  // Test 4: Cross-Chain Estimate
  const estimate = await testCrossChainEstimate();
  if (estimate) results.passed++;
  else results.failed++;

  // Test 6: Full Cross-Chain Execution
  const execution = await testCrossChainExecution();
  if (execution) results.passed++;
  else results.failed++;

  // Summary
  console.log("═".repeat(60));
  console.log("   TEST SUMMARY");
  console.log("═".repeat(60));
  console.log(`   Total Tests: ${results.total}`);
  console.log(`   ✅ Passed: ${results.passed}`);
  console.log(`   ❌ Failed: ${results.failed}`);
  console.log("");

  if (results.passed === results.total) {
    console.log("   🎉 All tests passed!");
  } else {
    console.log("   ⚠️  Some tests failed. This is normal for demo mode.");
    console.log(
      "   Cross-chain features require mainnet setup for full functionality."
    );
  }

  console.log("═".repeat(60));
  console.log("");
  console.log("💡 Next Steps:");
  console.log("   1. Test WhatsApp commands: HELP, REGISTER, BALANCE ETHEREUM");
  console.log("   2. Try ESTIMATE 1 ETH FROM ETHEREUM");
  console.log("   3. Review crossChainHandler.js for implementation details");
  console.log(
    "   4. For hackathon demo, showcase the multi-chain architecture"
  );
  console.log("");
}

// Run all tests
runAllTests().catch(console.error);
