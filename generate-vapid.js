/* Generate VAPID keys for Web Push. Run: node backend/generate-vapid.js
   Copy the two lines into backend/.env. Never share the private key. */
const crypto = require("crypto");
const ecdh = crypto.createECDH("prime256v1");
ecdh.generateKeys();
console.log("VAPID_PUBLIC_KEY=" + ecdh.getPublicKey().toString("base64url"));
console.log("VAPID_PRIVATE_KEY=" + ecdh.getPrivateKey().toString("base64url"));
console.log("VAPID_SUBJECT=mailto:you@example.com");
