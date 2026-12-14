const express = require("express");
const crypto = require("crypto");

const app = express();
app.use(express.json());

const CONFIG = {
  port: process.env.PORT || 4000,
  novapayBaseUrl: (process.env.NOVAPAY_BASE_URL || "https://novapay-upi-gateway.onrender.com").replace(/\/+$/, ""),
  novapayApiKey: process.env.NOVAPAY_API_KEY || "np_live_merchant_demo_key_01",
  webhookSecret: process.env.WEBHOOK_SECRET || process.env.NOVAPAY_WEBHOOK_SECRET || "change_this_webhook_secret",
  gameBaseUrl: (process.env.GAME_BASE_URL || "").replace(/\/+$/, ""),
};

// In-memory test store (resets on restart—good for testing)
const players = {
  PLR_101: {
    id: "PLR_101",
    name: "Test Player",
    walletBalance: 1000.0,
    logs: [],
  },
};

const pendingOrders = new Map(); // order_id -> { playerId, amount, merchantOrderId, status, deeplink, checkoutUrl }
const processedKeys = new Set();

function addLog(player, message) {
  player.logs.unshift({
    time: new Date().toISOString().replace("T", " ").slice(0, 19),
    message,
  });
  if (player.logs.length > 30) player.logs.length = 30;
}

function verifySignature(payload, secret) {
  if (!payload || !payload.sign) return false;
  const canonical = Object.keys(payload)
    .filter((k) => k !== "sign" && payload[k] !== undefined && payload[k] !== null)
    .sort()
    .map((k) => `${k}=${typeof payload[k] === "object" ? JSON.stringify(payload[k]) : payload[k]}`)
    .join("&");

  const expected = crypto.createHmac("sha256", secret).update(canonical).digest("hex");
  if (expected.length !== String(payload.sign).length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(payload.sign)));
}

function buildCheckoutUrl(orderId, merchantOrderId, amount, deeplink) {
  if (deeplink && /^https?:\/\//i.test(deeplink)) {
    return deeplink;
  }
  const params = new URLSearchParams({
    order_id: orderId || "",
    merchant_order_id: merchantOrderId || "",
    amount: Number(amount || 0).toFixed(2),
  });
  return `${CONFIG.novapayBaseUrl}/?${params.toString()}`;
}

app.get("/api/game/state", (req, res) => {
  const playerId = req.query.player_id || "PLR_101";
  const player = players[playerId] || players.PLR_101;
  res.json({
    ok: true,
    player,
    orders: Array.from(pendingOrders.values()).filter((o) => o.playerId === player.id).slice(0, 15),
    config: {
      novapayBaseUrl: CONFIG.novapayBaseUrl,
      webhookUrl: CONFIG.gameBaseUrl ? `${CONFIG.gameBaseUrl}/api/game/webhook` : "(set GAME_BASE_URL on host)",
    },
  });
});

// 1. Create Deposit Order via NovaPay
app.post("/api/game/deposit", async (req, res) => {
  try {
    const playerId = req.body.player_id || "PLR_101";
    const player = players[playerId] || players.PLR_101;
    const amount = Number(req.body.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ ok: false, message: "Enter a valid deposit amount" });
    }

    const merchantOrderId = `GAME_${player.id}_${Date.now()}`;
    const notifyUrl = CONFIG.gameBaseUrl ? `${CONFIG.gameBaseUrl}/api/game/webhook` : undefined;

    const r = await fetch(`${CONFIG.novapayBaseUrl}/api/h2h/create-order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": CONFIG.novapayApiKey,
      },
      body: JSON.stringify({
        amount: amount.toFixed(2),
        merchant_order_id: merchantOrderId,
        note: `Game deposit ${player.id}`,
        ...(notifyUrl ? { notify_url: notifyUrl } : {}),
      }),
    });

    const data = await r.json();
    if (!r.ok || data.code !== 200) {
      return res.status(400).json({ ok: false, message: data.message || "Failed to create order" });
    }

    const orderId = data.data.order_id;
    const orderAmount = Number(data.data.amount || amount).toFixed(2);
    const deeplink = data.data.deeplink || "";
    const checkoutUrl = buildCheckoutUrl(orderId, merchantOrderId, orderAmount, deeplink);

    const orderRecord = {
      order_id: orderId,
      merchant_order_id: merchantOrderId,
      playerId: player.id,
      amount: orderAmount,
      deeplink,
      checkout_url: checkoutUrl,
      status: data.data.status || "PENDING",
    };

    pendingOrders.set(orderRecord.order_id, orderRecord);
    addLog(player, `Created deposit order ${orderRecord.order_id} for ₹${orderRecord.amount}`);

    return res.json({ ok: true, order: orderRecord });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
});

// 2. Test Helper: Confirm order on NovaPay & credit player balance
app.post("/api/game/test-confirm", async (req, res) => {
  try {
    const { order_id, utr } = req.body || {};
    const order = pendingOrders.get(order_id);
    if (!order) {
      return res.status(404).json({ ok: false, message: "Order not found in test game" });
    }

    const r = await fetch(`${CONFIG.novapayBaseUrl}/api/h2h/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        order_id,
        utr: utr || `UTR${Date.now()}`,
      }),
    });
    const data = await r.json();
    if (!r.ok || data.code !== 200) {
      return res.status(400).json({ ok: false, message: data.message || "Confirm failed" });
    }

    const player = players[order.playerId];
    if (player && order.status !== "PAID") {
      order.status = "PAID";
      const key = `CONF_${order.order_id}`;
      if (!processedKeys.has(key)) {
        processedKeys.add(key);
        player.walletBalance = Number((player.walletBalance + Number(order.amount)).toFixed(2));
        addLog(player, `Confirmed & credited ₹${order.amount} (Order ${order.order_id})`);
      }
    }

    return res.json({ ok: true, walletBalance: player.walletBalance });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
});

// 3. Real Webhook Endpoint from NovaPay
app.post("/api/game/webhook", (req, res) => {
  const payload = req.body || {};
  if (!verifySignature(payload, CONFIG.webhookSecret)) {
    return res.status(401).json({ ok: false, message: "Invalid signature" });
  }

  if (payload.event === "payment.paid" && String(payload.status).toUpperCase() === "PAID") {
    const key = payload.order_id || payload.merchant_order_id;
    const localOrder = pendingOrders.get(payload.order_id);
    const playerId = (localOrder && localOrder.playerId) || "PLR_101";
    const player = players[playerId];

    if (player && key && !processedKeys.has(key)) {
      processedKeys.add(key);
      if (localOrder) localOrder.status = "PAID";
      player.walletBalance = Number((player.walletBalance + Number(payload.amount)).toFixed(2));
      addLog(player, `Webhook payment.paid: +₹${Number(payload.amount).toFixed(2)} (${key})`);
    }
  }

  return res.status(200).json({ ok: true });
});

// 4. Player Bank Payout via NovaPay /api/v1/payouts
app.post("/api/game/withdraw", async (req, res) => {
  try {
    const playerId = req.body.player_id || "PLR_101";
    const player = players[playerId] || players.PLR_101;
    const { beneficiary_name, account_number, ifsc, amount, mode } = req.body || {};
    const amt = Number(amount);

    if (!Number.isFinite(amt) || amt <= 0) {
      return res.status(400).json({ ok: false, message: "Enter a valid payout amount" });
    }
    if (player.walletBalance < amt) {
      return res.status(400).json({ ok: false, message: "Insufficient game wallet balance" });
    }

    // Lock balance locally first
    player.walletBalance = Number((player.walletBalance - amt).toFixed(2));
    const referenceId = `WDR_${player.id}_${Date.now()}`;

    const r = await fetch(`${CONFIG.novapayBaseUrl}/api/v1/payouts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": CONFIG.novapayApiKey,
      },
      body: JSON.stringify({
        beneficiary_name,
        account_number,
        ifsc,
        amount: amt.toFixed(2),
        mode: mode || "IMPS",
        reference_id: referenceId,
      }),
    });

    const data = await r.json();
    if (!r.ok || data.code !== 200) {
      // Refund locked balance on failure
      player.walletBalance = Number((player.walletBalance + amt).toFixed(2));
      addLog(player, `Payout failed (refunded ₹${amt.toFixed(2)}): ${data.message || "Error"}`);
      return res.status(400).json({ ok: false, message: data.message || "Payout failed" });
    }

    addLog(player, `Payout ${data.data.payout_id} initiated for ₹${amt.toFixed(2)} (${ifsc})`);
    return res.json({ ok: true, payout: data.data, walletBalance: player.walletBalance });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
});

// Simple Test Game UI
app.get("/", (req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>NovaPay Test Game</title>
  <style>
    body { font-family: Arial, sans-serif; background: #f3f4f6; margin: 0; padding: 16px; color: #111827; }
    .wrap { max-width: 680px; margin: 0 auto; }
    .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px; margin-bottom: 14px; }
    h1, h2 { margin: 0 0 10px; font-size: 18px; }
    h2 { font-size: 15px; }
    .bal { font-size: 24px; font-weight: 700; color: #059669; }
    input, select, button { width: 100%; padding: 9px; margin-bottom: 10px; border-radius: 6px; border: 1px solid #d1d5db; font-size: 13px; box-sizing: border-box; }
    button { background: #2563eb; color: #fff; border: none; font-weight: 600; cursor: pointer; }
    button.green { background: #059669; }
    button.gray { background: #4b5563; }
    .msg { padding: 10px; border-radius: 6px; background: #eff6ff; color: #1e40af; margin-bottom: 12px; font-size: 13px; word-break: break-word; }
    .log { font-size: 12px; border-bottom: 1px solid #f3f4f6; padding: 6px 0; }
    .toggle-row { display: flex; align-items: center; gap: 8px; font-size: 13px; margin-bottom: 10px; }
    .toggle-row input { width: auto; margin: 0; }
    code { background: #f3f4f6; padding: 2px 5px; border-radius: 4px; font-size: 12px; }
    a.btn-link { display: inline-block; margin-top: 6px; color: #2563eb; font-weight: 600; text-decoration: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>Test Game Wallet (PLR_101)</h1>
      <div>Game Wallet Balance</div>
      <div class="bal" id="balance">₹0.00</div>
      <div style="margin-top:8px; font-size:12px; color:#6b7280;" id="metaInfo"></div>
    </div>

    <div id="msgBox" class="msg" style="display:none;"></div>

    <div class="card">
      <h2>1. Deposit Coins (Pay-in)</h2>
      <form id="depForm">
        <input type="number" step="0.01" min="1" id="depAmount" value="200.00" placeholder="Amount (INR)" required />
        <label class="toggle-row">
          <input type="checkbox" id="autoRedirect" checked />
          <span>Automatically redirect to payment page after creating order</span>
        </label>
        <button type="submit">Create Deposit Order</button>
      </form>
      <div id="lastOrderBox" style="display:none; font-size:12px; background:#f9fafb; padding:10px; border-radius:6px;">
        <div><strong>Order ID:</strong> <span id="lastOrderId"></span></div>
        <div><strong>Raw Deeplink:</strong> <span id="lastDeeplink"></span></div>
        <div><a id="checkoutLink" class="btn-link" href="#" target="_blank" rel="noopener noreferrer">Open Checkout Page</a></div>
        <button type="button" class="green" id="confirmBtn" style="margin-top:8px;">Test Confirm Payment &amp; Credit Balance</button>
      </div>
    </div>

    <div class="card">
      <h2>2. Withdraw to Bank (Payout)</h2>
      <form id="wdrForm">
        <input type="text" id="wdrName" placeholder="Beneficiary Name" value="Test Player" required />
        <input type="text" id="wdrAcc" placeholder="Bank Account Number" value="50100123456789" required />
        <input type="text" id="wdrIfsc" placeholder="IFSC Code (e.g. HDFC0001234)" maxlength="11" value="HDFC0001234" required />
        <input type="number" step="0.01" min="1" id="wdrAmount" placeholder="Amount (INR)" value="100.00" required />
        <select id="wdrMode">
          <option value="IMPS">IMPS</option>
          <option value="NEFT">NEFT</option>
          <option value="RTGS">RTGS</option>
        </select>
        <button type="submit" class="gray">Request Bank Payout</button>
      </form>
    </div>

    <div class="card">
      <h2>Activity Log</h2>
      <div id="logs"></div>
    </div>
  </div>

  <script>
    let currentOrderId = null;

    function showMsg(text) {
      const el = document.getElementById("msgBox");
      el.textContent = text;
      el.style.display = "block";
    }

    async function refreshState() {
      const r = await fetch("/api/game/state?player_id=PLR_101");
      const data = await r.json();
      if (!data.ok) return;
      document.getElementById("balance").textContent = "₹" + Number(data.player.walletBalance).toFixed(2);
      document.getElementById("metaInfo").innerHTML =
        "Gateway: <code>" + data.config.novapayBaseUrl + "</code> | Webhook: <code>" + data.config.webhookUrl + "</code>";
      document.getElementById("logs").innerHTML = (data.player.logs || [])
        .map((l) => "<div class='log'>[" + l.time + "] " + l.message + "</div>")
        .join("") || "<div class='log'>No activity yet.</div>";
    }

    document.getElementById("depForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const amount = document.getElementById("depAmount").value;
      const shouldRedirect = document.getElementById("autoRedirect").checked;

      const r = await fetch("/api/game/deposit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ player_id: "PLR_101", amount }),
      });
      const data = await r.json();
      if (!data.ok) return showMsg("Error: " + data.message);

      currentOrderId = data.order.order_id;
      document.getElementById("lastOrderId").textContent = data.order.order_id;
      document.getElementById("lastDeeplink").textContent = data.order.deeplink || "(none)";
      const linkEl = document.getElementById("checkoutLink");
      linkEl.href = data.order.checkout_url;
      document.getElementById("lastOrderBox").style.display = "block";

      if (shouldRedirect && data.order.checkout_url) {
        window.location.href = data.order.checkout_url;
        return;
      }

      showMsg("Created order " + data.order.order_id);
      refreshState();
    });

    document.getElementById("confirmBtn").addEventListener("click", async () => {
      if (!currentOrderId) return;
      const r = await fetch("/api/game/test-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: currentOrderId }),
      });
      const data = await r.json();
      if (!data.ok) return showMsg("Error: " + data.message);
      showMsg("Payment confirmed! New Game Wallet: ₹" + Number(data.walletBalance).toFixed(2));
      refreshState();
    });

    document.getElementById("wdrForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const r = await fetch("/api/game/withdraw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          player_id: "PLR_101",
          beneficiary_name: document.getElementById("wdrName").value,
          account_number: document.getElementById("wdrAcc").value,
          ifsc: document.getElementById("wdrIfsc").value,
          amount: document.getElementById("wdrAmount").value,
          mode: document.getElementById("wdrMode").value,
        }),
      });
      const data = await r.json();
      if (!data.ok) return showMsg("Payout error: " + data.message);
      showMsg("Payout initiated: " + data.payout.payout_id);
      refreshState();
    });

    refreshState();
  </script>
</body>
</html>`);
});

app.listen(CONFIG.port, "0.0.0.0", () => {
  console.log(`Test game running on port ${CONFIG.port}`);
});