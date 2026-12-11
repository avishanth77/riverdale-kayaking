# 🔐 Google Authentication Setup Guide (Customer Booking Sign-In)

## How Google Sign-In Works in This Project

1. **Google Identity Services (Frontend — [public/index.html](../public/index.html)):**
   - Loads Google's official SDK (`https://accounts.google.com/gsi/client`).
   - Fetches `GET /api/auth/google/config` to check if `GOOGLE_CLIENT_ID` is configured.
   - When a customer clicks **Continue with Google**, Google displays its account chooser popup and returns a cryptographically signed **ID Token (JWT)** (`response.credential`).

2. **Backend Verification ([server.js](../server.js)):**
   - The frontend sends that token to `POST /api/auth/google`.
   - The server verifies the JWT signature, issuer (`accounts.google.com`), expiry, `email_verified: true`, and `audience === GOOGLE_CLIENT_ID` using Google's official `google-auth-library`.
   - The server signs a 7-day `HttpOnly` cookie (`customer_token`) with HMAC-SHA256 (`SESSION_SECRET`) and returns `{ name, email, picture }`.
   - The booking modal auto-fills the customer's **Full Name** and **Phone or Email**.

---

## Step-by-Step: How to Get Your `GOOGLE_CLIENT_ID` (Free)

1. **Open Google Cloud Console:** Go to [console.cloud.google.com](https://console.cloud.google.com/) and create or select a project (e.g., `Riverdale Kayaking`).
2. **Configure OAuth Consent Screen:**
   - Go to **APIs & Services** &rarr; **OAuth consent screen**.
   - Choose **External** and click **Create**.
   - Fill in App Name (`Riverdale Kayaking`), User Support Email, and Developer Contact Email. Save and continue.
3. **Create OAuth Client ID:**
   - Go to **APIs & Services** &rarr; **Credentials** &rarr; **Create Credentials** &rarr; **OAuth client ID**.
   - Application type: **Web application**.
   - Under **Authorized JavaScript origins**, add BOTH:
     - `http://localhost:3000` *(for local testing)*
     - `https://riverdale-kayaking.onrender.com` *(for your live Render site)*
   - Click **Create** and copy the **Client ID** (looks like `1234567890-abcxyz.apps.googleusercontent.com`).
4. **Add to Environment Variables:**
   - Locally: Add `GOOGLE_CLIENT_ID=your-client-id-here` to your `.env` file and restart `node server.js`.
   - On Render: Go to **Environment**, add `GOOGLE_CLIENT_ID` (and optionally `SESSION_SECRET`), and click **Save Changes**.
