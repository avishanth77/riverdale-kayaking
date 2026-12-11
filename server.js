require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { OAuth2Client } = require('google-auth-library');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update(process.env.MONGODB_URI || 'riverdale_local_session_secret').digest('hex');

// Trust Render / reverse proxy for accurate client IP & HTTPS detection
app.set('trust proxy', 1);

// Directories
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Ensure directories exist
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(PUBLIC_DIR)) fs.mkdirSync(PUBLIC_DIR, { recursive: true });

// Security Headers (configured to allow Google Identity Services Sign-In popup)
app.use(helmet({
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.tailwindcss.com", "https://accounts.google.com/gsi/client"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://accounts.google.com/gsi/style"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "data:", "https:"],
      frameSrc: ["'self'", "https://accounts.google.com"],
      connectSrc: ["'self'", "https://accounts.google.com"],
      frameAncestors: ["'none'"]
    }
  },
  frameguard: { action: 'deny' }
}));

// Middleware
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cookieParser());

// Serve uploaded images statically with nosniff
app.use('/uploads', express.static(UPLOADS_DIR, {
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
}));

// Rate Limiters
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts. Please try again in 15 minutes.' }
});

const bookingLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many booking requests. Please try again later.' }
});

// -------------------------------------------------------------
// Helper: Password Hashing (scrypt + legacy SHA-256 migration) & Auth
// -------------------------------------------------------------
const DEFAULT_SALT = 'riverdale_salt_2026';

function hashPassword(password, salt = DEFAULT_SALT) {
  return 'scrypt$' + crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

function verifyPassword(password, storedHash, salt = DEFAULT_SALT) {
  if (!storedHash || typeof storedHash !== 'string') return { valid: false, needsUpgrade: false };

  if (storedHash.startsWith('scrypt$')) {
    const expectedHex = storedHash.slice(7);
    const derived = crypto.scryptSync(String(password), String(salt), 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return { valid: false, needsUpgrade: false };
    return { valid: crypto.timingSafeEqual(derived, expected), needsUpgrade: false };
  }

  // Legacy SHA-256 verification with constant-time comparison
  const legacyHex = crypto.createHash('sha256').update(`${password}:${salt}`).digest('hex');
  const a = Buffer.from(legacyHex, 'hex');
  const b = Buffer.from(storedHash, 'hex');
  if (a.length !== b.length) return { valid: false, needsUpgrade: false };
  const valid = crypto.timingSafeEqual(a, b);
  return { valid, needsUpgrade: valid };
}

function isSameOriginRequest(req) {
  const host = req.get('host');
  const origin = req.get('origin');
  const referer = req.get('referer');

  if (origin) {
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  if (referer) {
    try {
      return new URL(referer).host === host;
    } catch {
      return false;
    }
  }
  return false;
}

// Auth Middleware
async function requireAuth(req, res, next) {
  const bearerToken = req.headers.authorization?.replace('Bearer ', '');
  const cookieToken = req.cookies.admin_token;
  const token = cookieToken || bearerToken;

  if (!token) {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }

  // CSRF defense for cookie-authenticated state-changing requests
  if (cookieToken && !bearerToken && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    if (!isSameOriginRequest(req)) {
      return res.status(403).json({ success: false, message: 'Cross-origin state-changing request blocked' });
    }
  }

  try {
    const isValid = await db.validateAdminSession(token);
    if (!isValid) {
      return res.status(401).json({ success: false, message: 'Session expired or invalid' });
    }
    const adminData = await db.getAdminData();
    req.admin = { username: adminData.username || 'admin' };
    next();
  } catch (err) {
    console.error('Auth error:', err);
    res.status(500).json({ success: false, message: 'Server auth error' });
  }
}

// -------------------------------------------------------------
// Multer Configuration for Image Uploads (Strict Extension, MIME & Magic Bytes)
// -------------------------------------------------------------
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, UPLOADS_DIR);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeBaseName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
    const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(4).toString('hex');
    cb(null, `${safeBaseName}-${uniqueSuffix}${ext}`);
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: function (req, file, cb) {
    const allowedExt = /^(jpeg|jpg|png|webp|gif)$/;
    const allowedMime = /^image\/(jpeg|jpg|png|webp|gif)$/;
    const ext = path.extname(file.originalname).toLowerCase().replace('.', '');
    const mime = (file.mimetype || '').toLowerCase();
    if (allowedExt.test(ext) && allowedMime.test(mime)) {
      return cb(null, true);
    }
    cb(new Error('Only raster image files (JPEG, PNG, WebP, GIF) are allowed!'));
  }
});

function hasValidImageMagicBytes(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    if (bytesRead < 4) return false;

    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
    // GIF: GIF87a or GIF89a
    if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return true;
    // WebP: RIFF....WEBP
    if (bytesRead >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true;

    return false;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------
// Authentication Endpoints
// -------------------------------------------------------------
app.post('/api/admin/login', loginLimiter, async (req, res) => {
  const { username, password } = req.body;
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ success: false, message: 'Username and password required' });
  }

  try {
    const adminData = await db.getAdminData();
    const salt = adminData.salt || DEFAULT_SALT;
    const { valid, needsUpgrade } = verifyPassword(password, adminData.passwordHash, salt);

    if (username !== (adminData.username || 'admin') || !valid) {
      return res.status(401).json({ success: false, message: 'Invalid username or password' });
    }

    // Transparently upgrade legacy SHA-256 hashes to scrypt on login
    if (needsUpgrade) {
      const newSalt = crypto.randomBytes(16).toString('hex');
      const newHash = hashPassword(password, newSalt);
      await db.saveAdminCredentials(null, newHash, newSalt);
    }

    // Generate secure session token
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(); // 7 days

    await db.addAdminSession(token, expiresAt);

    const isHttps = process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https';

    // Set cookie
    res.cookie('admin_token', token, {
      httpOnly: true,
      secure: isHttps,
      maxAge: 7 * 24 * 60 * 60 * 1000,
      sameSite: 'strict',
      path: '/'
    });

    res.json({ success: true, message: 'Login successful', username: adminData.username || 'admin' });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ success: false, message: 'Login error' });
  }
});

app.post('/api/admin/logout', async (req, res) => {
  const token = req.cookies.admin_token;
  if (token) {
    try {
      await db.removeAdminSession(token);
    } catch (err) {
      console.error('Logout error:', err);
    }
  }
  res.clearCookie('admin_token', { path: '/' });
  res.json({ success: true, message: 'Logged out successfully' });
});

app.get('/api/admin/me', async (req, res) => {
  const token = req.cookies.admin_token || req.headers.authorization?.replace('Bearer ', '');
  if (!token) {
    return res.json({ authenticated: false });
  }
  try {
    const isValid = await db.validateAdminSession(token);
    if (!isValid) {
      return res.json({ authenticated: false });
    }
    const adminData = await db.getAdminData();
    res.json({
      authenticated: true,
      username: adminData.username || 'admin',
      database: db.isMongoConnected() ? 'MongoDB Cloud Database' : 'Local JSON Database'
    });
  } catch (err) {
    res.json({ authenticated: false });
  }
});

// -------------------------------------------------------------
// Customer Google Sign-In (OAuth 2.0 / OpenID Connect ID Token)
// -------------------------------------------------------------
function signCustomerSession(payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyCustomerSession(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

app.get('/api/auth/google/config', (req, res) => {
  res.json({
    enabled: Boolean(GOOGLE_CLIENT_ID),
    clientId: GOOGLE_CLIENT_ID || null
  });
});

app.post('/api/auth/google', bookingLimiter, async (req, res) => {
  if (!googleClient || !GOOGLE_CLIENT_ID) {
    return res.status(503).json({
      success: false,
      message: 'Google Sign-In is not configured yet. Add GOOGLE_CLIENT_ID to your .env file.'
    });
  }

  const { credential } = req.body || {};
  if (typeof credential !== 'string' || !credential) {
    return res.status(400).json({ success: false, message: 'Missing Google credential token' });
  }

  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID
    });
    const payload = ticket.getPayload();
    if (!payload || !payload.email || payload.email_verified !== true) {
      return res.status(401).json({ success: false, message: 'Google account email is not verified' });
    }

    const user = {
      sub: payload.sub,
      name: payload.name || payload.email.split('@')[0],
      email: payload.email,
      picture: payload.picture || '',
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000
    };

    const sessionToken = signCustomerSession(user);
    const isHttps = process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https';

    res.cookie('customer_token', sessionToken, {
      httpOnly: true,
      secure: isHttps,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: '/'
    });

    res.json({
      success: true,
      user: { name: user.name, email: user.email, picture: user.picture }
    });
  } catch (err) {
    console.error('Google auth verification error:', err.message);
    res.status(401).json({ success: false, message: 'Invalid or expired Google Sign-In token' });
  }
});

app.get('/api/auth/me', (req, res) => {
  const session = verifyCustomerSession(req.cookies.customer_token);
  if (!session) {
    return res.json({ authenticated: false });
  }
  res.json({
    authenticated: true,
    user: { name: session.name, email: session.email, picture: session.picture }
  });
});

app.post('/api/auth/guest', bookingLimiter, (req, res) => {
  const parsed = z.object({
    name: z.string().trim().min(1).max(120),
    contact: z.string().trim().min(3).max(120)
  }).safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ success: false, message: 'Please enter a valid name and email/phone' });
  }

  const user = {
    name: parsed.data.name,
    email: parsed.data.contact,
    picture: '',
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000
  };

  const sessionToken = signCustomerSession(user);
  const isHttps = process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https';

  res.cookie('customer_token', sessionToken, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/'
  });

  res.json({ success: true, user: { name: user.name, email: user.email, picture: '' } });
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('customer_token', { path: '/' });
  res.json({ success: true });
});

app.post('/api/admin/change-credentials', requireAuth, async (req, res) => {
  const { currentPassword, newUsername, newPassword } = req.body;
  if (typeof currentPassword !== 'string' || !currentPassword) {
    return res.status(400).json({ success: false, message: 'Current password is required to verify identity' });
  }

  try {
    const adminData = await db.getAdminData();
    const salt = adminData.salt || DEFAULT_SALT;
    const { valid } = verifyPassword(currentPassword, adminData.passwordHash, salt);
    if (!valid) {
      return res.status(400).json({ success: false, message: 'Current password is incorrect' });
    }

    let finalUsername = adminData.username || 'admin';
    if (typeof newUsername === 'string' && newUsername.trim()) {
      finalUsername = newUsername.trim().slice(0, 64);
    }

    let newHash = adminData.passwordHash;
    let newSalt = salt;
    if (typeof newPassword === 'string' && newPassword.trim()) {
      if (newPassword.trim().length < 6) {
        return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });
      }
      newSalt = crypto.randomBytes(16).toString('hex');
      newHash = hashPassword(newPassword.trim(), newSalt);
    }

    await db.saveAdminCredentials(finalUsername, newHash, newSalt);
    res.json({
      success: true,
      message: 'Admin credentials updated successfully in MongoDB and local storage!',
      username: finalUsername
    });
  } catch (err) {
    console.error('Update credentials error:', err);
    res.status(500).json({ success: false, message: 'Failed to update credentials' });
  }
});

app.post('/api/admin/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword || newPassword.length < 6) {
    return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });
  }

  try {
    const adminData = await db.getAdminData();
    const salt = adminData.salt || DEFAULT_SALT;
    const { valid } = verifyPassword(currentPassword, adminData.passwordHash, salt);
    if (!valid) {
      return res.status(400).json({ success: false, message: 'Current password is incorrect' });
    }

    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = hashPassword(newPassword, newSalt);
    await db.saveAdminCredentials(null, newHash, newSalt);
    res.json({ success: true, message: 'Password updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to update password' });
  }
});

// -------------------------------------------------------------
// Image Upload Endpoint (Protected + Magic-Byte Checked)
// -------------------------------------------------------------
app.post('/api/upload', requireAuth, upload.single('photo'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No file uploaded' });
  }
  if (!hasValidImageMagicBytes(req.file.path)) {
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    return res.status(400).json({ success: false, message: 'Invalid image file signature' });
  }
  const fileUrl = `/uploads/${req.file.filename}`;
  res.json({
    success: true,
    message: 'File uploaded successfully',
    url: fileUrl,
    filename: req.file.filename,
    size: req.file.size
  });
});

// -------------------------------------------------------------
// Site Content & Photos API
// -------------------------------------------------------------
app.get('/api/content', async (req, res) => {
  try {
    const content = await db.getContent();
    res.json({ success: true, content });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to read content' });
  }
});

const ALLOWED_CONTENT_KEYS = ['hero', 'about', 'tours', 'why', 'instagram', 'reelSlides', 'packages', 'contact', 'faq'];

const imageSrcSchema = z.string().trim().max(1000).refine(
  (val) => val.startsWith('/uploads/') || val.startsWith('https://') || val.startsWith('http://'),
  'Invalid image URL scheme'
);

const instagramPostSchema = z.object({
  src: imageSrcSchema.optional(),
  alt: z.string().trim().max(200).optional(),
  likes: z.union([z.string(), z.number()]).optional(),
  comments: z.union([z.string(), z.number()]).optional(),
  location: z.string().trim().max(120).optional(),
  caption: z.string().trim().max(1000).optional(),
  tags: z.string().trim().max(300).optional()
});

const packageSchema = z.object({
  name: z.string().trim().min(1).max(120),
  price: z.coerce.number().min(0).max(1000000),
  description: z.string().trim().max(1000).optional(),
  slot: z.string().trim().max(100).optional(),
  duration: z.string().trim().max(100).optional(),
  badge: z.string().trim().max(60).optional()
});

const bookingSchema = z.object({
  name: z.string().trim().min(1).max(120),
  contact: z.string().trim().min(3).max(120),
  tourId: z.string().trim().max(80).optional(),
  date: z.string().trim().min(4).max(40),
  slot: z.string().trim().max(80).optional(),
  kayakers: z.coerce.number().int().min(1).max(50).default(2),
  notes: z.string().trim().max(1000).optional()
});

app.put('/api/content', requireAuth, async (req, res) => {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ success: false, message: 'Invalid content payload' });
    }
    const current = await db.getContent();
    const updated = { ...current };
    for (const key of ALLOWED_CONTENT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) {
        updated[key] = req.body[key];
      }
    }
    await db.saveContent(updated);
    res.json({ success: true, message: 'Content updated successfully', content: updated });
  } catch (err) {
    console.error('Update content error:', err);
    res.status(500).json({ success: false, message: 'Failed to update content' });
  }
});

app.put('/api/content/photos', requireAuth, async (req, res) => {
  try {
    const photoSectionSchema = z.record(z.string(), z.string().max(1000)).optional();
    const parsed = z.object({
      hero: photoSectionSchema,
      about: photoSectionSchema,
      tours: photoSectionSchema,
      why: photoSectionSchema
    }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: 'Invalid photos payload' });
    }
    const { hero, about, tours, why } = parsed.data;
    const current = await db.getContent();

    if (hero) current.hero = { ...(current.hero || {}), ...hero };
    if (about) current.about = { ...(current.about || {}), ...about };
    if (tours) current.tours = { ...(current.tours || {}), ...tours };
    if (why) current.why = { ...(current.why || {}), ...why };

    await db.saveContent(current);
    res.json({ success: true, message: 'Photos updated successfully', content: current });
  } catch (err) {
    console.error('Update photos error:', err);
    res.status(500).json({ success: false, message: 'Failed to update photos' });
  }
});

// Instagram photos management
app.post('/api/content/instagram', requireAuth, async (req, res) => {
  try {
    const parsed = instagramPostSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: 'Invalid Instagram post payload' });
    }
    const d = parsed.data;
    const current = await db.getContent();
    if (!Array.isArray(current.instagram)) current.instagram = [];

    const newPost = {
      id: 'insta-' + Date.now(),
      src: d.src || 'https://images.pexels.com/photos/1927054/pexels-photo-1927054.jpeg?auto=compress&cs=tinysrgb&w=900&fm=webp',
      alt: d.alt || 'Riverdale Kayaking Kadalundi photo',
      likes: String(d.likes ?? crypto.randomInt(300, 700)),
      comments: String(d.comments ?? crypto.randomInt(15, 45)),
      location: d.location || 'Balathiruthi, Kadalundi',
      caption: d.caption || 'Another peaceful day gliding on Kadalundi mangrove waters! 🛶🌿',
      tags: d.tags || '#RiverdaleKayaking #Kadalundi #MangrovePaddle'
    };

    current.instagram.unshift(newPost);
    await db.saveContent(current);
    res.json({ success: true, message: 'Instagram photo added', post: newPost, instagram: current.instagram });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to add Instagram photo' });
  }
});

app.put('/api/content/instagram/:id', requireAuth, async (req, res) => {
  try {
    const parsed = instagramPostSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: 'Invalid Instagram post update' });
    }
    const current = await db.getContent();
    const id = req.params.id;
    const index = (current.instagram || []).findIndex(p => p.id === id);
    if (index === -1) {
      return res.status(404).json({ success: false, message: 'Instagram photo not found' });
    }

    const d = parsed.data;
    current.instagram[index] = {
      ...current.instagram[index],
      ...(d.src !== undefined && { src: d.src }),
      ...(d.alt !== undefined && { alt: d.alt }),
      ...(d.likes !== undefined && { likes: String(d.likes) }),
      ...(d.comments !== undefined && { comments: String(d.comments) }),
      ...(d.location !== undefined && { location: d.location }),
      ...(d.caption !== undefined && { caption: d.caption }),
      ...(d.tags !== undefined && { tags: d.tags }),
      id: id // preserve ID
    };

    await db.saveContent(current);
    res.json({ success: true, message: 'Instagram photo updated', post: current.instagram[index] });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to update Instagram photo' });
  }
});

app.delete('/api/content/instagram/:id', requireAuth, async (req, res) => {
  try {
    const current = await db.getContent();
    const id = req.params.id;
    const initialLen = (current.instagram || []).length;
    current.instagram = (current.instagram || []).filter(p => p.id !== id);

    if (current.instagram.length === initialLen) {
      return res.status(404).json({ success: false, message: 'Instagram photo not found' });
    }

    await db.saveContent(current);
    res.json({ success: true, message: 'Instagram photo deleted', instagram: current.instagram });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to delete Instagram photo' });
  }
});

// Reel Slides Management
app.put('/api/content/reel-slides', requireAuth, async (req, res) => {
  try {
    const { slides } = req.body;
    if (!Array.isArray(slides)) {
      return res.status(400).json({ success: false, message: 'Slides must be an array' });
    }
    const current = await db.getContent();
    current.reelSlides = slides;
    await db.saveContent(current);
    res.json({ success: true, message: 'Reel slides updated', reelSlides: current.reelSlides });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to update reel slides' });
  }
});

// -------------------------------------------------------------
// Packages & Pricing CRUD API
// -------------------------------------------------------------
app.get('/api/packages', async (req, res) => {
  try {
    const content = await db.getContent();
    res.json({ success: true, packages: content.packages || [] });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch packages' });
  }
});

app.post('/api/packages', requireAuth, async (req, res) => {
  try {
    const parsed = packageSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: 'Package name and valid price are required' });
    }
    const { name, price, description, slot, duration, badge } = parsed.data;

    const content = await db.getContent();
    if (!Array.isArray(content.packages)) content.packages = [];

    const id = 'pkg-' + Date.now();
    const newPkg = {
      id,
      name,
      price,
      description: description || '',
      slot: slot || 'Morning 9:00 AM',
      duration: duration || '2.5 Hours',
      badge: badge || ''
    };

    content.packages.push(newPkg);
    await db.saveContent(content);

    res.status(201).json({ success: true, message: 'Package added successfully', package: newPkg });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to add package' });
  }
});

app.put('/api/packages/:id', requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const parsed = packageSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: 'Invalid package update payload' });
    }
    const { name, price, description, slot, duration, badge } = parsed.data;

    const content = await db.getContent();
    if (!Array.isArray(content.packages)) content.packages = [];

    const index = content.packages.findIndex(p => p.id === id);
    if (index === -1) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }

    content.packages[index] = {
      ...content.packages[index],
      ...(name !== undefined && { name: String(name).trim() }),
      ...(price !== undefined && { price: Number(price) }),
      ...(description !== undefined && { description: String(description).trim() }),
      ...(slot !== undefined && { slot: String(slot).trim() }),
      ...(duration !== undefined && { duration: String(duration).trim() }),
      ...(badge !== undefined && { badge: String(badge).trim() })
    };

    await db.saveContent(content);
    res.json({ success: true, message: 'Package updated successfully', package: content.packages[index] });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to update package' });
  }
});

app.delete('/api/packages/:id', requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const content = await db.getContent();
    if (!Array.isArray(content.packages)) content.packages = [];

    const initialLen = content.packages.length;
    content.packages = content.packages.filter(p => p.id !== id);

    if (content.packages.length === initialLen) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }

    await db.saveContent(content);
    res.json({ success: true, message: 'Package deleted successfully', packages: content.packages });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to delete package' });
  }
});

// -------------------------------------------------------------
// Bookings API (Public Submission & Admin Management)
// -------------------------------------------------------------
const TOUR_PRICE_MAP = {
  'sunrise-paddling': { name: 'Sunrise Mangrove Kayaking', price: 1200 },
  'guided-tours': { name: 'Kadalundi Mangrove Eco Tour', price: 1500 },
  'group-events': { name: 'Balathiruthi Group Expedition', price: 1350 },
  'private-expeditions': { name: 'Private Sunset Kayaking', price: 1800 }
};

// Public Booking Submission (From Customer Website)
app.post('/api/bookings', bookingLimiter, async (req, res) => {
  try {
    const parsed = bookingSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: 'Please provide valid name, contact, date, and kayaker count (1-50)' });
    }

    const { name, contact, tourId, date, slot, kayakers: count, notes } = parsed.data;
    const tourKey = tourId || 'sunrise-paddling';

    // Fetch dynamic package price from database
    const content = await db.getContent();
    const dynamicPkg = (content.packages || []).find(p => p.id === tourKey);

    let tourName = 'Kadalundi Mangrove Tour';
    let unitPrice = 1200;

    if (dynamicPkg) {
      tourName = dynamicPkg.name;
      unitPrice = dynamicPkg.price;
    } else if (TOUR_PRICE_MAP[tourKey]) {
      tourName = TOUR_PRICE_MAP[tourKey].name;
      unitPrice = TOUR_PRICE_MAP[tourKey].price;
    }

    const totalPrice = unitPrice * count;

    const currentYear = new Date().getFullYear();
    const randomSuffix = crypto.randomInt(1000, 10000);
    const refId = `RDK-${currentYear}-${randomSuffix}`;
    const bookingId = `bk-${Date.now()}`;

    const newBooking = {
      id: bookingId,
      refId: refId,
      name: name.trim(),
      contact: contact.trim(),
      tourId: tourKey,
      tourName: tourName,
      date: date,
      slot: slot || 'Sunrise 6:00 AM',
      kayakers: count,
      unitPrice: unitPrice,
      totalPrice: totalPrice,
      status: 'Pending',
      notes: notes ? notes.trim() : '',
      createdAt: new Date().toISOString()
    };

    const savedBooking = await db.createBooking(newBooking);

    res.status(201).json({
      success: true,
      message: 'Booking submitted successfully',
      booking: savedBooking
    });
  } catch (err) {
    console.error('Create booking error:', err);
    res.status(500).json({ success: false, message: 'Failed to create booking' });
  }
});

// Admin: Get all bookings with filtering & search
app.get('/api/bookings', requireAuth, async (req, res) => {
  try {
    const bookings = await db.getBookings();
    const { status, search, sortBy } = req.query;

    let filtered = [...bookings];

    if (status && status !== 'All') {
      filtered = filtered.filter(b => b.status.toLowerCase() === status.toLowerCase());
    }

    if (search) {
      const q = search.toLowerCase();
      filtered = filtered.filter(b =>
        b.name?.toLowerCase().includes(q) ||
        b.refId?.toLowerCase().includes(q) ||
        b.contact?.toLowerCase().includes(q) ||
        b.tourName?.toLowerCase().includes(q)
      );
    }

    if (sortBy === 'dateAsc') {
      filtered.sort((a, b) => new Date(a.date) - new Date(b.date));
    } else if (sortBy === 'priceDesc') {
      filtered.sort((a, b) => b.totalPrice - a.totalPrice);
    } else if (sortBy === 'priceAsc') {
      filtered.sort((a, b) => a.totalPrice - b.totalPrice);
    } else {
      // Default: newest createdAt first
      filtered.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }

    res.json({ success: true, count: filtered.length, bookings: filtered });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch bookings' });
  }
});

// Admin: Booking Statistics
app.get('/api/bookings/stats', requireAuth, async (req, res) => {
  try {
    const bookings = await db.getBookings();
    const total = bookings.length;
    const pending = bookings.filter(b => b.status === 'Pending').length;
    const confirmed = bookings.filter(b => b.status === 'Confirmed').length;
    const completed = bookings.filter(b => b.status === 'Completed').length;
    const cancelled = bookings.filter(b => b.status === 'Cancelled').length;

    // Revenue from confirmed and completed bookings
    const activeRevenue = bookings
      .filter(b => b.status === 'Confirmed' || b.status === 'Completed')
      .reduce((sum, b) => sum + (b.totalPrice || 0), 0);

    const totalKayakers = bookings
      .filter(b => b.status !== 'Cancelled')
      .reduce((sum, b) => sum + (b.kayakers || 0), 0);

    res.json({
      success: true,
      stats: {
        total,
        pending,
        confirmed,
        completed,
        cancelled,
        activeRevenue,
        totalKayakers
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to compute stats' });
  }
});

// Admin: Update Booking Status
app.patch('/api/bookings/:id/status', requireAuth, async (req, res) => {
  try {
    const { status } = req.body;
    const validStatuses = ['Pending', 'Confirmed', 'Completed', 'Cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const refId = req.params.id;
    const updated = await db.updateBooking(refId, {
      status,
      updatedAt: new Date().toISOString()
    });

    if (!updated) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    res.json({ success: true, message: `Status updated to ${status}`, booking: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to update status' });
  }
});

// Admin: Update Booking Notes
app.patch('/api/bookings/:id/notes', requireAuth, async (req, res) => {
  try {
    const { notes } = req.body;
    const refId = req.params.id;
    const updated = await db.updateBooking(refId, {
      notes: notes !== undefined ? String(notes).trim() : '',
      updatedAt: new Date().toISOString()
    });

    if (!updated) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    res.json({ success: true, message: 'Notes updated', booking: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to update notes' });
  }
});

// Admin: Delete Booking
app.delete('/api/bookings/:id', requireAuth, async (req, res) => {
  try {
    const refId = req.params.id;
    const deleted = await db.deleteBooking(refId);

    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    res.json({ success: true, message: 'Booking deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to delete booking' });
  }
});

// Admin: Export Bookings to CSV
app.get('/api/bookings/export/csv', requireAuth, async (req, res) => {
  try {
    const bookings = await db.getBookings();
    const headers = ['Reference ID', 'Customer Name', 'Contact', 'Experience', 'Date', 'Time Slot', 'Kayakers', 'Total Price (INR)', 'Status', 'Notes', 'Created At'];

    const rows = bookings.map(b => [
      `"${b.refId || ''}"`,
      `"${(b.name || '').replace(/"/g, '""')}"`,
      `"${(b.contact || '').replace(/"/g, '""')}"`,
      `"${(b.tourName || '').replace(/"/g, '""')}"`,
      `"${b.date || ''}"`,
      `"${b.slot || ''}"`,
      b.kayakers || 1,
      b.totalPrice || 0,
      `"${b.status || 'Pending'}"`,
      `"${(b.notes || '').replace(/"/g, '""')}"`,
      `"${b.createdAt || ''}"`
    ]);

    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="riverdale_kayaking_bookings_${Date.now()}.csv"`);
    res.send(csvContent);
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to export CSV' });
  }
});

app.get(['/login', '/login/'], (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

// -------------------------------------------------------------
// Protected Secret God Route (Server-side redirect: ZERO flash/blink)
// -------------------------------------------------------------
app.get(['/god', '/god/', '/god/index.html'], async (req, res) => {
  const token = req.cookies.admin_token;
  if (!token) {
    return res.redirect(302, '/god/login');
  }
  try {
    const isValid = await db.validateAdminSession(token);
    if (!isValid) {
      return res.redirect(302, '/god/login');
    }
    res.sendFile(path.join(PUBLIC_DIR, 'god', 'index.html'));
  } catch (err) {
    res.redirect(302, '/god/login');
  }
});

app.get(['/god/login', '/god/login/'], (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'god', 'login.html'));
});

// Decoy 404 handler for traditional /admin routes to deceive bots & scanners
app.use('/admin', (req, res) => {
  res.status(404).sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// -------------------------------------------------------------
// Static UI Routes
// -------------------------------------------------------------
// Serve public website files (excluding protected god dashboard above)
app.use(express.static(PUBLIC_DIR));

// Fallback for public website
app.use((req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// -------------------------------------------------------------
// Start Server with Database Initialization
// -------------------------------------------------------------
async function startServer() {
  await db.initDB();

  app.listen(PORT, () => {
    console.log(`====================================================`);
    console.log(`🛶 Riverdale Kayaking Node.js Server Running!`);
    console.log(`🌐 Public Website:  http://localhost:${PORT}`);
    console.log(`⚙️  Admin Panel:     http://localhost:${PORT}/god`);
    console.log(`🔑 Admin Access:    Secret shortcut Ctrl+Shift+9 or mobile gesture`);
    console.log(`💾 Database:        ${db.isMongoConnected() ? 'MongoDB Cloud Atlas' : 'Local JSON Store (data/)'}`);
    console.log(`====================================================`);
  });
}

startServer();
