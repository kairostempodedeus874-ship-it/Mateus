import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from "@whiskeysockets/baileys";
import express from "express";
import cors from "cors";
import multer from "multer";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---- Railway: data dir persistente ----
const dataDir = process.env.DATA_DIR || __dirname;
const authDir = path.join(dataDir, "auth_info");
const mediaFolder = path.join(dataDir, "media");

// Garante que pastas existam
for (const dir of [authDir, mediaFolder]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log("[INIT] Pasta criada:", dir);
  }
}

const PORT = process.env.PORT || 3001;

const app = express();
app.use(cors());
app.use(express.json());

// Multer config for file uploads
const storage = multer.diskStorage({
  destination: mediaFolder,
  filename: (req, file, cb) => {
    const safeName = Buffer.from(file.originalname, "latin1").toString("utf8").replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, Date.now() + "_" + safeName);
  },
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

let sock = null;
let connectionState = "disconnected";
let currentQR = null;
let currentPairingCode = null;
let connectedPhone = null;
let messageQueue = [];
let isProcessing = false;

// ---- Pairing code pending phone ----
let pendingPhoneNumber = null;
let pairingCodeError = null;

// ---- Logs for debugging ----
let serverLogs = [];
const MAX_LOGS = 200;

function addLog(level, message) {
  const entry = { timestamp: new Date().toISOString(), level, message };
  serverLogs.push(entry);
  if (serverLogs.length > MAX_LOGS) serverLogs.shift();
  console.log("[" + level.toUpperCase() + "] " + message);
}

// ---- Conversation Storage (in-memory) ----
const conversations = new Map();
const MAX_CONVERSATION_MESSAGES = 500;

function storeMessage(jid, direction, content, contentType = "text") {
  if (!conversations.has(jid)) {
    conversations.set(jid, { messages: [], lastActivity: Date.now() });
  }
  const conv = conversations.get(jid);
  conv.messages.push({
    direction,
    content,
    contentType,
    timestamp: new Date().toISOString(),
  });
  conv.lastActivity = Date.now();
  if (conv.messages.length > MAX_CONVERSATION_MESSAGES) {
    conv.messages = conv.messages.slice(-MAX_CONVERSATION_MESSAGES);
  }
}

// ---- Auto-reply AI ----
let autoReplyConfig = {
  enabled: false,
  apiKey: "",
  systemPrompt: "Você é um assistente virtual da WZCobrança. Responda de forma educada e profissional.\n\nQuando relevante, você pode solicitar o envio de mídias usando:\n[IMG:nome-arquivo.jpg] para enviar uma imagem\n[VID:nome-arquivo.mp4] para enviar um vídeo\nColoque o comando em uma linha separada.",
};

// ---- WhatsApp Connection ----

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function clearAuthState() {
  try {
    if (fs.existsSync(authDir)) {
      fs.rmSync(authDir, { recursive: true, force: true });
      addLog("info", "Auth state limpo");
    }
    fs.mkdirSync(authDir, { recursive: true });
  } catch (err) {
    addLog("error", "Erro ao limpar auth: " + err.message);
  }
}

async function startWhatsApp() {
  // If already running, don't start again
  if (sock && connectionState !== "disconnected") {
    addLog("info", "Já iniciado, ignorando start duplicado");
    return;
  }

  addLog("info", "Iniciando WhatsApp...");

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  addLog("info", "Baileys version: " + version.join(".") + " (latest: " + isLatest + ")");

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    browser: ["Mac OS", "Safari", "10.15.7"],
    shouldIgnoreJid: (jid) => jid?.includes("newsletter"),
    markOnlineOnConnect: false,
    keepAliveIntervalMs: 30000,
    defaultQueryTimeoutMs: 60000,
    connectTimeoutMs: 60000,
    emitOwnEvents: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;

    addLog("info", "Connection update: " + JSON.stringify({ connection, qr: !!qr, receivedPendingNotifications }));

    if (qr) {
      currentQR = qr;
      currentPairingCode = null;
      connectionState = "qr";
      addLog("info", "QR code recebido");
    }

    if (connection === "open") {
      connectionState = "connected";
      currentQR = null;
      currentPairingCode = null;
      pendingPhoneNumber = null;
      pairingCodeError = null;
      connectedPhone = sock.user?.id?.split(":")[0] || null;
      addLog("info", "Conectado! Numero: " + connectedPhone);
      processQueue();
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errorMessage = lastDisconnect?.error?.message || "unknown";
      addLog("error", "Conexão fechada. Status: " + statusCode + ", Erro: " + errorMessage);
      if (statusCode === DisconnectReason.loggedOut) {
        connectionState = "disconnected";
        currentQR = null;
        currentPairingCode = null;
        connectedPhone = null;
        sock = null;
        await clearAuthState();
      } else {
        connectionState = "connecting";
        sock = null;
        await delay(5000);
        startWhatsApp();
      }
    }

    // ---- PAIRING CODE LOGIC ----
    // Pairing code must be requested when socket is in "connecting" state or QR is received
    if (pendingPhoneNumber && (connection === "connecting" || qr)) {
      addLog("info", "Tentando gerar pairing code para: " + pendingPhoneNumber);
      try {
        // IMPORTANT: Wait for socket to be ready - up to 5 seconds
        await delay(3000);
        const code = await sock.requestPairingCode(pendingPhoneNumber);
        currentPairingCode = code;
        currentQR = null;
        connectionState = "pairing";
        pairingCodeError = null;
        addLog("info", "Pairing code gerado: " + code);
      } catch (err) {
        addLog("error", "Erro ao gerar pairing code: " + err.message);
        pairingCodeError = err.message;
        // Try again after 5 seconds
        await delay(5000);
        if (pendingPhoneNumber && sock) {
          try {
            const retryCode = await sock.requestPairingCode(pendingPhoneNumber);
            currentPairingCode = retryCode;
            currentQR = null;
            connectionState = "pairing";
            pairingCodeError = null;
            addLog("info", "Pairing code gerado (retry): " + retryCode);
          } catch (retryErr) {
            addLog("error", "Retry pairing code falhou: " + retryErr.message);
            pairingCodeError = retryErr.message;
          }
        }
      }
    }
  });

  // ---- AI Auto-Reply: Listen for incoming messages ----
  sock.ev.on("messages.upsert", async ({ messages }) => {
    if (!autoReplyConfig.enabled || !autoReplyConfig.apiKey) return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;
      if (!msg.message) continue;

      const userJid = msg.key.remoteJid;

      // ---- TEXT: get text content ----
      const textContent =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        msg.message.videoMessage?.caption ||
        "";

      if (!textContent || textContent.trim().length === 0) continue;

      addLog("info", "Mensagem recebida de: " + userJid + " | Texto: " + textContent.substring(0, 80));

      storeMessage(userJid, "incoming", textContent, "text");

      try {
        const aiResponse = await callOpenAI(textContent);
        await processAiResponse(userJid, aiResponse);
      } catch (err) {
        addLog("error", "Erro IA: " + err.message);
      }
    }
  });
}

// ---- OpenAI GPT Call ----
async function callOpenAI(userMessage) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + autoReplyConfig.apiKey,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: autoReplyConfig.systemPrompt },
        { role: "user", content: userMessage },
      ],
      max_tokens: 500,
      temperature: 0.7,
    }),
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error("OpenAI API error " + response.status + ": " + errBody);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || "";
}

// ---- Process AI response (handles media commands) ----
async function processAiResponse(userJid, response) {
  if (!response || !response.trim()) return;

  function extractMediaCommand(text, prefix) {
    const startIdx = text.indexOf(prefix);
    if (startIdx === -1) return null;
    const endIdx = text.indexOf("]", startIdx);
    if (endIdx === -1) return null;
    return {
      full: text.substring(startIdx, endIdx + 1),
      fileName: text.substring(startIdx + prefix.length, endIdx).trim(),
    };
  }

  const imgMatch = extractMediaCommand(response, "[IMG:");
  const vidMatch = extractMediaCommand(response, "[VID:");

  if (imgMatch) {
    const imgPath = path.join(mediaFolder, imgMatch.fileName);
    if (fs.existsSync(imgPath)) {
      let caption = response.replace(imgMatch.full, "").trim();
      if (!caption) caption = undefined;
      await sock.sendMessage(userJid, {
        image: { url: imgPath },
        caption: caption,
      });
      storeMessage(userJid, "outgoing", caption || "[Imagem]", "image");
      addLog("info", "IA enviou imagem: " + imgMatch.fileName);
      return;
    } else {
      addLog("info", "IA imagem nao encontrada: " + imgMatch.fileName);
      const cleanText = response.replace(imgMatch.full, "(imagem nao disponivel)").trim();
      await sock.sendMessage(userJid, { text: cleanText });
      storeMessage(userJid, "outgoing", cleanText, "text");
      return;
    }
  }

  if (vidMatch) {
    const vidPath = path.join(mediaFolder, vidMatch.fileName);
    if (fs.existsSync(vidPath)) {
      let caption = response.replace(vidMatch.full, "").trim();
      if (!caption) caption = undefined;
      await sock.sendMessage(userJid, {
        video: { url: vidPath },
        caption: caption,
      });
      storeMessage(userJid, "outgoing", caption || "[Video]", "video");
      addLog("info", "IA enviou video: " + vidMatch.fileName);
      return;
    } else {
      addLog("info", "IA video nao encontrado: " + vidMatch.fileName);
      const cleanText = response.replace(vidMatch.full, "(video nao disponivel)").trim();
      await sock.sendMessage(userJid, { text: cleanText });
      storeMessage(userJid, "outgoing", cleanText, "text");
      return;
    }
  }

  await sock.sendMessage(userJid, { text: response });
  storeMessage(userJid, "outgoing", response, "text");
  addLog("info", "IA respondeu: " + response.substring(0, 80));
}

// ---- Message Queue ----

async function processQueue() {
  if (isProcessing || messageQueue.length === 0) return;
  isProcessing = true;

  while (messageQueue.length > 0) {
    const msg = messageQueue.shift();
    try {
      const jid = msg.phone + "@s.whatsapp.net";
      await sock.sendMessage(jid, { text: msg.text });
      await delay(30000 + Math.random() * 30000);
    } catch (err) {
      addLog("error", "Erro ao enviar: " + err.message);
    }
  }

  isProcessing = false;
}

// ---- API Endpoints ----

app.get("/", (req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    whatsapp: connectionState,
    phone: connectedPhone,
    queue: messageQueue.length,
    aiEnabled: autoReplyConfig.enabled,
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    status: connectionState,
    qrCode: currentQR,
    pairingCode: currentPairingCode,
    phoneNumber: connectedPhone,
    queueSize: messageQueue.length,
    pairingError: pairingCodeError,
  });
});

app.post("/api/connect", async (req, res) => {
  if (connectionState === "connected") {
    return res.json({ status: "connected", phoneNumber: connectedPhone });
  }
  connectionState = "connecting";
  currentQR = null;
  currentPairingCode = null;
  pendingPhoneNumber = null;
  pairingCodeError = null;
  startWhatsApp();

  let attempts = 0;
  while (attempts < 30) {
    await delay(1000);
    if (currentQR || currentPairingCode || connectionState === "connected") break;
    attempts++;
  }

  res.json({
    status: connectionState,
    qrCode: currentQR,
    pairingCode: currentPairingCode,
    phoneNumber: connectedPhone,
  });
});

app.post("/api/pair", async (req, res) => {
  const { phoneNumber } = req.body;
  if (!phoneNumber) {
    return res.status(400).json({ error: "Numero de telefone obrigatorio" });
  }

  // Clean the phone number
  const cleanPhone = phoneNumber.replace(/\D/g, "");
  if (cleanPhone.length < 10) {
    return res.status(400).json({ error: "Numero de telefone invalido. Use formato: 5511999998888" });
  }

  // Validate: must start with country code (55 for Brazil)
  if (!cleanPhone.startsWith("55")) {
    addLog("warn", "Numero sem codigo do pais: " + cleanPhone);
    return res.status(400).json({ error: "Numero deve incluir o codigo do pais (ex: 55 para Brasil). Formato: 5511999998888" });
  }

  // Reset state
  pendingPhoneNumber = cleanPhone;
  pairingCodeError = null;
  currentQR = null;
  currentPairingCode = null;
  connectionState = "connecting";

  addLog("info", "Pair iniciado para: " + cleanPhone);

  // Start WhatsApp if not running
  if (!sock || connectionState === "disconnected") {
    startWhatsApp();
  }

  // Wait for pairing code to be generated
  let attempts = 0;
  while (attempts < 30) {
    await delay(1000);
    if (currentPairingCode) {
      return res.json({ status: "pairing", pairingCode: currentPairingCode });
    }
    if (pairingCodeError) {
      return res.status(500).json({ error: "Falha ao gerar codigo: " + pairingCodeError });
    }
    if (connectionState === "connected") {
      return res.json({ status: "connected", phoneNumber: connectedPhone });
    }
    attempts++;
  }

  // If still no pairing code, return connecting status
  res.json({
    status: "connecting",
    message: "Aguardando conexão com WhatsApp... O pairing code será gerado automaticamente. Tente atualizar em alguns segundos.",
  });
});

app.post("/api/disconnect", async (req, res) => {
  if (sock) {
    try { await sock.logout(); } catch {}
    sock = null;
  }
  connectionState = "disconnected";
  currentQR = null;
  currentPairingCode = null;
  connectedPhone = null;
  pendingPhoneNumber = null;
  pairingCodeError = null;
  messageQueue = [];
  await clearAuthState();
  res.json({ status: "disconnected" });
});

app.post("/api/send", (req, res) => {
  const { phone, text } = req.body;
  if (!phone || !text) {
    return res.status(400).json({ error: "phone e text obrigatorios" });
  }
  if (connectionState !== "connected") {
    return res.status(400).json({ error: "WhatsApp nao conectado" });
  }
  messageQueue.push({ phone, text });
  processQueue();
  res.json({ success: true, queueSize: messageQueue.length });
});

// ---- Auto-Reply AI Endpoints ----

app.get("/api/auto-reply/status", (req, res) => {
  res.json({
    enabled: autoReplyConfig.enabled,
    systemPrompt: autoReplyConfig.systemPrompt,
    hasApiKey: !!autoReplyConfig.apiKey,
  });
});

app.post("/api/auto-reply/config", (req, res) => {
  const { enabled, apiKey, systemPrompt } = req.body;
  if (apiKey !== undefined) autoReplyConfig.apiKey = apiKey;
  if (systemPrompt !== undefined) autoReplyConfig.systemPrompt = systemPrompt;
  if (enabled !== undefined) autoReplyConfig.enabled = enabled;

  addLog("info", "Config auto-reply atualizada. Ativo: " + autoReplyConfig.enabled + " | Tem chave: " + !!autoReplyConfig.apiKey);

  res.json({ success: true, enabled: autoReplyConfig.enabled, hasApiKey: !!autoReplyConfig.apiKey });
});

// ---- Media Management Endpoints ----

app.get("/api/media/list", (req, res) => {
  try {
    const files = fs.readdirSync(mediaFolder).map((name) => {
      const filePath = path.join(mediaFolder, name);
      const stat = fs.statSync(filePath);
      const ext = path.extname(name).toLowerCase();
      let type = "file";
      if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"].includes(ext)) type = "image";
      else if ([".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext)) type = "video";
      return {
        name,
        type,
        size: stat.size,
        sizeFormatted: formatSize(stat.size),
        modifiedAt: stat.mtime.toISOString(),
      };
    }).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: "Erro ao listar arquivos: " + err.message });
  }
});

app.post("/api/media/upload", upload.single("file"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Nenhum arquivo enviado" });
  }
  addLog("info", "Media upload: " + req.file.originalname + " -> " + req.file.filename);
  res.json({
    success: true,
    file: {
      name: req.file.filename,
      originalName: req.file.originalname,
      size: req.file.size,
      sizeFormatted: formatSize(req.file.size),
    },
  });
});

app.delete("/api/media/:filename", (req, res) => {
  const fileName = req.params.filename;
  if (fileName.includes("..") || fileName.includes("/") || fileName.includes("\")) {
    return res.status(400).json({ error: "Nome de arquivo invalido" });
  }
  const filePath = path.join(mediaFolder, fileName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Arquivo nao encontrado" });
  }
  try {
    fs.unlinkSync(filePath);
    addLog("info", "Media delete: " + fileName);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Erro ao deletar: " + err.message });
  }
});

function formatSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}

// ---- Conversation Viewer Endpoints ----

app.get("/api/conversations", (req, res) => {
  const list = [];
  for (const [jid, conv] of conversations) {
    const lastMsg = conv.messages[conv.messages.length - 1];
    const phone = jid.split("@")[0];
    list.push({
      jid,
      phone,
      messageCount: conv.messages.length,
      lastActivity: new Date(conv.lastActivity).toISOString(),
      lastMessage: lastMsg ? lastMsg.content.substring(0, 120) : "",
      lastDirection: lastMsg ? lastMsg.direction : "",
      lastTimestamp: lastMsg ? lastMsg.timestamp : "",
    });
  }
  list.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));
  res.json({ conversations: list });
});

app.get("/api/conversations/:jid/messages", (req, res) => {
  const jid = decodeURIComponent(req.params.jid);
  const conv = conversations.get(jid);
  if (!conv) {
    return res.json({ jid, messages: [] });
  }
  const limit = parseInt(req.query.limit) || 200;
  const messages = conv.messages.slice(-limit);
  res.json({ jid, messages });
});

// ---- Logs Endpoint ----
app.get("/api/logs", (req, res) => {
  res.json({ logs: serverLogs });
});

// ---- Health check ----
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    connection: connectionState,
    version: "2.0",
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("====================================");
  console.log("  Servidor WhatsApp rodando!");
  console.log("  Porta: " + PORT);
  console.log("  Dados: " + dataDir);
  console.log("  Auto-resposta IA: " + (autoReplyConfig.enabled ? "ATIVADA" : "desativada"));
  console.log("  Pasta medias: " + mediaFolder);
  console.log("====================================");
});
