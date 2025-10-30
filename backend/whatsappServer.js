require("dotenv").config();
const express = require("express");
const bodyParser = require("body-parser");
const { handleIncomingMessage } = require("./whatsappHandler");
// CCTP Relayer not needed - using Wormhole NTT which has automatic relaying
// const { getRelayer } = require("./cctpRelayer");

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());

// Health check
app.get("/", (req, res) => {
  res.json({
    status: "SolChat WhatsApp Bot Running",
    timestamp: new Date().toISOString(),
  });
});

// Twilio WhatsApp webhook endpoint
app.post("/whatsapp", async (req, res) => {
  try {
    const { From, Body } = req.body;

    console.log(`Message from ${From}: ${Body}`);

    // Process message asynchronously
    handleIncomingMessage(From, Body).catch((err) => {
      console.error("Error handling message:", err);
    });

    // Respond immediately to Twilio (required)
    res.status(200).send("OK");
  } catch (error) {
    console.error("Webhook error:", error);
    res.status(500).send("Error");
  }
});

// Start server
app.listen(PORT, async () => {
  console.log(`SolChat running on port ${PORT}`);
  console.log(`Webhook URL: http://localhost:${PORT}/whatsapp`);
  console.log(`Make sure to expose this URL using ngrok for Twilio`);

  console.log(
    `Using Wormhole NTT for cross-chain bridging (automatic relaying)`
  );
});

module.exports = app;
