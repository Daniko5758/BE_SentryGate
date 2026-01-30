import mysql from "mysql2/promise";
import dotenv from "dotenv";

dotenv.config();

const dbConfig = {
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
};

async function runMigration() {
    console.log("🐘 Memulai Database Migration...");
    let connection;

    try {
        // 1. Koneksi ke MySQL (Tanpa pilih database dulu)
        connection = await mysql.createConnection(dbConfig);
        
        // 2. Buat Database kalau belum ada
        await connection.query(`CREATE DATABASE IF NOT EXISTS ${process.env.DB_NAME}`);
        console.log(`✅ Database '${process.env.DB_NAME}' siap.`);

        // 3. Pindah ke Database tersebut
        await connection.changeUser({ database: process.env.DB_NAME });

        // 4. Buat Tabel DOCUMENTS (Vault Gallery)
        const createDocsTable = `
            CREATE TABLE IF NOT EXISTS documents (
                id INT AUTO_INCREMENT PRIMARY KEY,
                owner_address VARCHAR(42) NOT NULL,
                cid VARCHAR(255) NOT NULL,
                filename VARCHAR(255) NOT NULL,
                category VARCHAR(50) DEFAULT 'Uncategorized',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                INDEX (owner_address)
            );
        `;
        await connection.query(createDocsTable);
        console.log("✅ Tabel 'documents' siap.");

        // 5. Buat Tabel FAUCET_CLAIMS (Gasless Logic)
        const createFaucetTable = `
            CREATE TABLE IF NOT EXISTS faucet_claims (
                id INT AUTO_INCREMENT PRIMARY KEY,
                wallet_address VARCHAR(42) NOT NULL UNIQUE,
                amount DECIMAL(20, 2) DEFAULT 0,
                tx_hash VARCHAR(66) NOT NULL,
                claimed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
        await connection.query(createFaucetTable);
        console.log("✅ Tabel 'faucet_claims' siap.");

        console.log("\n🎉 MIGRATION SUCCESS! Database SentryGate siap digunakan.");

    } catch (error) {
        console.error("❌ MIGRATION FAILED:", error);
    } finally {
        if (connection) await connection.end();
    }
}

runMigration();