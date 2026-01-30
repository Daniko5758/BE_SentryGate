import express from "express";
import cors from "cors";
import multer from "multer";
import dotenv from "dotenv";
import { ethers } from "ethers";
import { GoogleGenerativeAI } from "@google/generative-ai";
import axios from "axios";
import FormData from "form-data";
import mysql from "mysql2/promise";
import fs from "fs";

// 1. INIT & CONFIG
dotenv.config();
const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors()); // Wajib biar bisa diakses Frontend Next.js
app.use(express.json());

// Setup Multer (File disimpan di RAM sementara)
const upload = multer({ storage: multer.memoryStorage() });

// Database Connection
const dbPool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// Setup Services
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
const adminWallet = new ethers.Wallet(process.env.PRIVATE_KEY_ADMIN, provider);

// 2. LOAD SMART CONTRACTS
// A. SentryGate Contract (Main)
// Pastikan file sentryABI.json ada di satu folder dengan index.js!
let SENTRY_GUARD_ABI;
try {
    const rawABI = fs.readFileSync("./abi/SentryGuard.json");
    SENTRY_GUARD_ABI = JSON.parse(rawABI);
} catch (error) {
    console.error("❌ Gagal baca sentryABI.json. Pastikan filenya ada!");
    process.exit(1);
}

const sentryContract = new ethers.Contract(
    process.env.SENTRY_GUARD_ADDRESS,
    SENTRY_GUARD_ABI,
    provider
);

// B. Mock IDRX Contract (Token)
// ABI Minimalis khusus Minting
const IDRX_ABI = ["function mint(address to, uint256 amount) external"];
const idrxContract = new ethers.Contract(process.env.IDRX_TOKEN_ADDRESS, IDRX_ABI, adminWallet);


// --- HELPER: GATEKEEPER x402 ---
async function checkX402Status(walletAddress) {
    if (!ethers.isAddress(walletAddress)) return { isValid: false };
    try {
        // Panggil fungsi view di smart contract
        const result = await sentryContract.verifyPayment(walletAddress);
        // Result berupa array/object: [isActive, expiry, credits]
        return { isValid: result[0] }; 
    } catch (error) {
        console.error("RPC Error:", error.message);
        return { isValid: false };
    }
}

// ==========================================
// API ENDPOINTS
// ==========================================

// 0. ROOT CHECK (Biar tau server nyala)
app.get("/", (req, res) => {
    res.json({ message: "🛡️ SentryGate API is Running!", version: "1.0.0" });
});

// 1. CONFIG (Kirim Alamat Contract ke Frontend)
app.get("/api/config", (req, res) => {
    res.json({ contractAddress: process.env.SENTRY_GUARD_ADDRESS });
});

// 2. STATUS CHECK (Gatekeeper)
app.get("/api/status/:walletAddress", async (req, res) => {
    const { walletAddress } = req.params;
    const status = await checkX402Status(walletAddress);
    res.json({ status: status.isValid ? "active" : "inactive" });
});

// 3. GASLESS FAUCET (Mint IDRX)
app.post("/api/faucet", async (req, res) => {
    try {
        const { walletAddress } = req.body;
        if (!walletAddress) return res.status(400).json({ error: "No Address" });

        // Cek DB
        const [rows] = await dbPool.execute("SELECT * FROM faucet_claims WHERE wallet_address = ?", [walletAddress]);
        if (rows.length > 0) return res.status(403).json({ error: "Sudah pernah claim!" });

        // Mint Token (Desimal 2 -> 1 Juta Token)
        const amount = ethers.parseUnits("1000000", 2); 
        console.log(`[FAUCET] Sending to ${walletAddress}...`);
        
        const tx = await idrxContract.mint(walletAddress, amount);
        await tx.wait();

        // Simpan DB
        await dbPool.execute(
            "INSERT INTO faucet_claims (wallet_address, amount, tx_hash) VALUES (?, ?, ?)",
            [walletAddress, 1000000, tx.hash]
        );

        res.json({ success: true, tx_hash: tx.hash });
    } catch (error) {
        console.error("[FAUCET ERROR]", error);
        res.status(500).json({ error: "Faucet Failed" });
    }
});

// 4. UPLOAD (Storage + DB Index)
app.post("/api/upload", upload.single("document"), async (req, res) => {
    try {
        const { walletAddress, category } = req.body;
        const file = req.file;

        if (!await checkX402Status(walletAddress).then(r => r.isValid)) {
            return res.status(402).json({ error: "Payment Required" });
        }

        // Upload Pinata
        const formData = new FormData();
        formData.append("file", file.buffer, file.originalname);
        const metadata = JSON.stringify({
            name: `SentryGate_${walletAddress}_${Date.now()}`,
            keyvalues: { owner: walletAddress, category: category || "Uncategorized" }
        });
        formData.append("pinataMetadata", metadata);
        formData.append("pinataOptions", JSON.stringify({ cidVersion: 1 }));

        const pinataRes = await axios.post(
            "https://api.pinata.cloud/pinning/pinFileToIPFS",
            formData,
            { headers: { Authorization: `Bearer ${process.env.PINATA_JWT}`, ...formData.getHeaders() } }
        );

        const ipfsCid = pinataRes.data.IpfsHash;

        // Simpan MySQL
        await dbPool.execute(
            "INSERT INTO documents (owner_address, cid, filename, category) VALUES (?, ?, ?, ?)",
            [walletAddress, ipfsCid, file.originalname, category || "Uncategorized"]
        );

        res.json({ success: true, cid: ipfsCid });
    } catch (error) {
        console.error("[UPLOAD ERROR]", error);
        res.status(500).json({ error: "Upload Failed" });
    }
});

// 5. AI SCAN (On-Demand)
app.post("/api/scan", upload.single("document"), async (req, res) => {
    try {
        const { walletAddress } = req.body;
        const file = req.file;

        if (!await checkX402Status(walletAddress).then(r => r.isValid)) {
            return res.status(402).json({ error: "Payment Required" });
        }

        const model = genAI.getGenerativeModel({ 
            model: "gemini-2.5-flash",
            generationConfig: { responseMimeType: "application/json" }
        });
        
        const prompt = `Analisis dokumen ini. Output JSON valid: { "summary": "...", "risk": "Low/High", "type": "..." }`;
        const result = await model.generateContent([
            prompt, 
            { inlineData: { data: file.buffer.toString("base64"), mimeType: file.mimetype } }
        ]);

        res.json({ success: true, data: JSON.parse(result.response.text()) });
    } catch (error) {
        console.error("[AI ERROR]", error);
        res.status(500).json({ error: "AI Failed" });
    }
});

// 6. GET DOCUMENTS
app.get("/api/documents/:walletAddress", async (req, res) => {
    try {
        const [rows] = await dbPool.execute(
            "SELECT * FROM documents WHERE owner_address = ? ORDER BY created_at DESC", 
            [req.params.walletAddress]
        );
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: "DB Error" });
    }
});

app.listen(PORT, () => {
    console.log(`🚀 SentryGate Backend running on port ${PORT}`);
});