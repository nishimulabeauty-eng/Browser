# Turtle Browser

A browser-style panel opened by a Safari bookmarklet. It runs inside the current Safari page; it is not a separate browser and cannot bypass Safari security, school filters, or network restrictions.

## Render settings
- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Health check: `/api/health`

## Environment variables
- `FIREBASE_DATABASE_URL`: Firebase Realtime Database URL.
- `FIREBASE_SERVICE_ACCOUNT`: complete service-account JSON stored only as a secret Render environment variable. Never commit it to GitHub or paste it into chat.

Ask a parent/guardian to help create and store the service-account key securely. The server starts without Firebase variables, but bookmark sync endpoints remain unavailable until configured.

## API
- `GET /api/health`
- `GET /api/bookmarks` (Firebase ID token required)
- `PUT /api/bookmarks` (Firebase ID token required)

The bookmarklet currently saves bookmarks locally in Safari. Firebase sign-in and cloud sync are not connected yet.

## Make the Safari bookmarklet
After Render deploys, replace YOUR-RENDER-SERVICE.onrender.com with your Render service hostname in this code:

```javascript
javascript:(()=>{const s=document.createElement('script');s.src='https://YOUR-RENDER-SERVICE.onrender.com/bookmarklet.js';document.documentElement.appendChild(s)})()
```

Create a Safari bookmark, edit its address, and replace it with the code above. Tap that bookmark while on a webpage to open or close the Turtle Browser panel.
