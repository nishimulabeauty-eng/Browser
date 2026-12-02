const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const app = express();
const PORT = process.env.PORT || 3000;
app.use(cors({ origin: true }));
app.use(express.json({ limit: "100kb" }));
app.use(express.static("public"));

let firebaseReady = false;
if (process.env.FIREBASE_DATABASE_URL && process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
      databaseURL: process.env.FIREBASE_DATABASE_URL
    });
    firebaseReady = true;
  } catch (err) { console.error("Firebase setup failed:", err.message); }
}
app.get("/api/health", (_req, res) => res.json({ok:true,service:"Turtle Browser API",firebaseReady}));
app.get("/", (_req, res) => res.type("text").send("Turtle Browser API is running."));
async function requireUser(req,res,next) {
  if (!firebaseReady) return res.status(503).json({error:"Firebase is not configured on the server yet."});
  const h=req.headers.authorization||"", token=h.startsWith("Bearer ")?h.slice(7):"";
  if (!token) return res.status(401).json({error:"Sign-in token required."});
  try { req.user=await admin.auth().verifyIdToken(token); next(); }
  catch (_e) { res.status(401).json({error:"Invalid or expired sign-in token."}); }
}
app.get("/api/bookmarks",requireUser,async(req,res)=>{
  try { const s=await admin.database().ref("users/"+req.user.uid+"/bookmarks").get(); res.json({bookmarks:s.exists()?s.val():[]}); }
  catch(_e){res.status(500).json({error:"Could not load bookmarks."});}
});
app.put("/api/bookmarks",requireUser,async(req,res)=>{
  const b=req.body&&req.body.bookmarks;
  if(!Array.isArray(b)||b.length>100)return res.status(400).json({error:"Send an array of at most 100 bookmarks."});
  const safe=b.map(x=>({title:String(x.title||"Bookmark").slice(0,80),url:String(x.url||"").slice(0,2048)})).filter(x=>/^https?:\/\//i.test(x.url));
  try{await admin.database().ref("users/"+req.user.uid+"/bookmarks").set(safe);res.json({ok:true,count:safe.length});}
  catch(_e){res.status(500).json({error:"Could not save bookmarks."});}
});
app.listen(PORT,()=>console.log("Turtle Browser listening on "+PORT));