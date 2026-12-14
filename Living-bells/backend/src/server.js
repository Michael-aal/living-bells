import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'
import { prisma, tenantContext } from './db.js'
import { reportingPeriodFromEndDate, validateReportingWeekDates } from './reporting-calendar.js'

const app = express()
const PORT = Number(process.env.PORT || 5000)
if ((process.env.NODE_ENV === 'production' || process.env.RENDER_SERVICE_ID) && !String(process.env.JWT_SECRET || '').trim()) {
  throw new Error('JWT_SECRET must be configured in production before the server can start')
}
const JWT_SECRET = String(process.env.JWT_SECRET || 'local-development-only-not-for-production')
const DEV_RECOVERY_SECRET = String(process.env.DEV_ADMIN_RECOVERY_SECRET || '').trim()
const DEV_RECOVERY_ENCRYPTION_KEY = crypto.createHash('sha256').update(String(process.env.DEV_RECOVERY_ENCRYPTION_KEY || JWT_SECRET)).digest()

const RESEND_API_KEY = String(process.env.RESEND_API_KEY || '').trim()
const RESEND_FROM_EMAIL = String(process.env.RESEND_FROM_EMAIL || '').trim()
const APP_BASE_URL = String(process.env.APP_BASE_URL || 'https://living-bells.vercel.app').replace(/\/$/, '')
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER_SERVICE_ID)
// Emergency platform lock: only Developer accounts may authenticate until this is explicitly lifted.
const DEVELOPER_ONLY_MODE = true

const devRecoveryRequestWindows = new Map()
const devRecoveryAttemptWindows = new Map()
function allowRecoveryAction(store, key, limit, windowMs) {
  const now = Date.now()
  const current = store.get(key)
  if (!current || now - current.startedAt >= windowMs) {
    store.set(key, { startedAt: now, count: 1 })
    return true
  }
  if (current.count >= limit) return false
  current.count += 1
  return true
}

function escapeEmailHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

async function sendPlatformEmail({ to, subject, text, html }) {
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL) return false
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: RESEND_FROM_EMAIL, to: [to], subject, text, html }),
  })
  if (!response.ok) throw new Error(`Email provider rejected a message (HTTP ${response.status})`)
  return true
}

function generateRecoveryKey() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = crypto.randomBytes(20)
  let raw = ''
  for (const byte of bytes) raw += alphabet[byte % alphabet.length]
  return `LB-${raw.slice(0, 5)}-${raw.slice(5, 10)}-${raw.slice(10, 15)}-${raw.slice(15, 20)}`
}

function encryptRecoveryKey(value) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', DEV_RECOVERY_ENCRYPTION_KEY, iv)
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return { encrypted: Buffer.concat([encrypted, tag]).toString('base64'), nonce: iv.toString('base64') }
}

function decryptRecoveryKey(encrypted, nonce) {
  const packed = Buffer.from(encrypted, 'base64')
  const iv = Buffer.from(nonce, 'base64')
  const tag = packed.subarray(packed.length - 16)
  const ciphertext = packed.subarray(0, packed.length - 16)
  const decipher = crypto.createDecipheriv('aes-256-gcm', DEV_RECOVERY_ENCRYPTION_KEY, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

async function getOrCreateDevRecoveryKey(user) {
  if (user.devRecoveryKeyEncrypted && user.devRecoveryKeyNonce) {
    return { key: decryptRecoveryKey(user.devRecoveryKeyEncrypted, user.devRecoveryKeyNonce), created: false }
  }
  const key = generateRecoveryKey()
  const encrypted = encryptRecoveryKey(key)
  await prisma.user.update({
    where: { id: user.id },
    data: { devRecoveryKeyEncrypted: encrypted.encrypted, devRecoveryKeyNonce: encrypted.nonce, devRecoveryKeyCreatedAt: new Date() },
  })
  return { key, created: true }
}

async function createDevRecoveryNotification(userId) {
  return prisma.notification.create({
    data: {
      userId,
      type: 'SECURITY',
      title: 'Developer recovery key ready',
      message: 'Your encrypted recovery key is available in Developer Console → Security. Keep it private and use it if you need to recover this account.',
      metadata: { action: 'developer-recovery-key' },
    },
  })
}

const allowedOrigins = new Set([
  APP_BASE_URL,
  ...String(process.env.CORS_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean),
].map(value => {
  try { return new URL(value).origin } catch { return null }
}).filter(Boolean))

if (!IS_PRODUCTION) {
  for (const origin of ['http://localhost:3000', 'http://localhost:4173', 'http://localhost:5173']) allowedOrigins.add(origin)
}

app.set('trust proxy', 1)
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true)
    const error = new Error('Origin is not allowed by the Living Bells API.')
    error.code = 'CORS_ORIGIN_DENIED'
    callback(error)
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Client-Request-Id'],
  maxAge: 86400,
}))
app.use(express.json({ limit: '1mb' }))

// Per-process fallback limiter. Keep the map bounded; use a shared store if the
// API is later scaled across multiple instances.
function createIpRateLimiter({ limit, windowMs, message }) {
  const windows = new Map()
  return (req, res, next) => {
    const now = Date.now()
    const key = req.ip || req.socket?.remoteAddress || 'unknown'
    let window = windows.get(key)
    if (!window || now - window.startedAt >= windowMs) {
      window = { startedAt: now, count: 0 }
      windows.set(key, window)
    }
    if (window.count >= limit) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((windowMs - (now - window.startedAt)) / 1000))))
      return res.status(429).json({ message })
    }
    window.count += 1
    if (windows.size > 10000) {
      for (const [address, entry] of windows) {
        if (now - entry.startedAt >= windowMs) windows.delete(address)
      }
    }
    next()
  }
}

const loginRateLimiter = createIpRateLimiter({
  limit: 10,
  windowMs: 15 * 60 * 1000,
  message: 'Too many sign-in attempts. Please wait 15 minutes before trying again.',
})
const registrationRateLimiter = createIpRateLimiter({
  limit: 8,
  windowMs: 60 * 60 * 1000,
  message: 'Too many registration attempts. Please try again later.',
})
const activationRateLimiter = createIpRateLimiter({
  limit: 5,
  windowMs: 15 * 60 * 1000,
  message: 'Too many activation attempts. Please wait before trying again.',
})
const bootstrapRateLimiter = createIpRateLimiter({
  limit: 5,
  windowMs: 15 * 60 * 1000,
  message: 'Too many bootstrap attempts. Please wait before trying again.',
})

function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, name: user.name, email: user.email }, JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' })
}

async function authenticate(req, res, next) {
  const header = req.headers.authorization
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return res.status(401).json({ message: 'Authentication required' })
  try {
    const claims = jwt.verify(token, JWT_SECRET)
    const user = await prisma.user.findUnique({ where: { id: Number(claims.sub) }, select: { id: true, name: true, email: true, role: true, churchId: true, isActive: true, deletedAt: true } })
    if (!user || !user.isActive || user.deletedAt) return res.status(401).json({ message: 'Account is inactive or no longer exists' })
    if (DEVELOPER_ONLY_MODE && user.role !== 'DEV') return res.status(403).json({ message: 'Living Bells is temporarily restricted to Developer accounts.' })
    const adminNeedsChurchSetup = user.role === 'ADMIN' && !user.churchId
    if (user.role !== 'DEV' && !user.churchId && !adminNeedsChurchSetup) return res.status(403).json({ message: 'This account is not assigned to a church. Contact support.' })
    if (adminNeedsChurchSetup && !['/api/church/onboarding', '/api/auth/me'].includes(req.path)) return res.status(403).json({ message: 'Complete your Church & Admin Registration before accessing the dashboard.', code: 'CHURCH_SETUP_REQUIRED' })
    if (user.role !== 'DEV' && user.churchId) {
      const church = await prisma.church.findUnique({ where: { id: user.churchId }, select: { isActive: true } })
      if (!church || !church.isActive) return res.status(403).json({ message: 'This church is currently inactive. Staff access will return when the church administrator is reactivated.' })
    }
    req.user = { ...claims, sub: user.id, name: user.name, email: user.email, role: user.role, churchId: user.churchId, setupRequired: adminNeedsChurchSetup }
    tenantContext.run({ churchId: user.churchId, role: user.role }, next)
  } catch (error) {
    if (error?.name === 'JsonWebTokenError' || error?.name === 'TokenExpiredError') return res.status(401).json({ message: 'Invalid or expired token' })
    next(error)
  }
}

function requireAdmin(req, res, next) {
  if (!['ADMIN', 'DEV'].includes(req.user?.role)) return res.status(403).json({ message: 'Admin or developer access is required' })
  next()
}

function requireDev(req, res, next) {
  if (req.user?.role !== 'DEV') return res.status(403).json({ message: 'Developer access is required' })
  next()
}

async function requireDevReady(req, res, next) {
  if (req.user?.role !== 'DEV') return res.status(403).json({ message: 'Developer access is required' })
  const user = await prisma.user.findUnique({ where: { id: Number(req.user.sub) }, select: { mustChangePassword: true } })
  if (!user) return res.status(401).json({ message: 'Developer account not found' })
  if (user.mustChangePassword) return res.status(403).json({ message: 'Complete developer password setup before accessing the console', code: 'DEV_PASSWORD_SETUP_REQUIRED' })
  next()
}

function requireStaff(req, res, next) {
  if (req.user?.role !== 'STAFF') return res.status(403).json({ message: 'Only staff accounts can record church operations' })
  next()
}

function currentUserId(req) {
  return Number(req.user?.sub)
}

async function retireUserAccount(tx, { id, role, passwordHash, deletedAt = new Date() }) {
  const normalizedRole = String(role || '').toUpperCase()
  if (!['ADMIN', 'STAFF'].includes(normalizedRole)) {
    throw new Error('Only Admin and Staff accounts can be retired through this operation.')
  }

  if (typeof passwordHash !== 'string' || !passwordHash) throw new Error('A precomputed retirement credential hash is required.')
  const uniqueSuffix = crypto.randomBytes(8).toString('hex')
  const accountLabel = normalizedRole === 'ADMIN' ? 'administrator' : 'staff member'

  const result = await tx.user.updateMany({
    where: { id, role: normalizedRole, deletedAt: null },
    data: {
      name: `Deleted ${accountLabel}`,
      email: `deleted-${normalizedRole.toLowerCase()}-${id}-${Date.now()}-${uniqueSuffix}@deleted.invalid`,
      passwordHash,
      isActive: false,
      deletedAt,
      resetTokenHash: null,
      resetTokenExpiresAt: null,
      emailVerifyTokenHash: null,
      emailVerifyExpiresAt: null,
      devRecoveryKeyEncrypted: null,
      devRecoveryKeyNonce: null,
      devRecoveryKeyCreatedAt: null,
    },
  })
  if (result.count !== 1) {
    const error = new Error('Account was already deleted or is no longer available.')
    error.code = 'ACCOUNT_NOT_FOUND'
    throw error
  }
  return { id, isActive: false, deletedAt }
}

function ownRecordFilter(req) {
  return req.user?.role === 'STAFF' ? { recordedById: currentUserId(req) } : undefined
}

app.get('/api/auth/staff-invitation', async (req, res, next) => {
  try {
    const code = String(req.query.code || '').trim().toUpperCase()
    if (!code) return res.status(400).json({ message: 'Staff code is required' })

    const codeHash = crypto.createHash('sha256').update(code).digest('hex')
    const invitation = await prisma.staffInvitation.findFirst({
      where: { codeHash, usedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true, expiresAt: true, church: { select: { isActive: true } } },
    })
    if (!invitation) return res.status(404).json({ message: 'Invalid, expired or already used staff code' })
    if (!invitation.church?.isActive) return res.status(403).json({ message: 'This church is currently inactive. Staff registration is paused until its administrator is reactivated.' })

    res.json({ id: invitation.id, expiresAt: invitation.expiresAt })
  } catch (error) {
    next(error)
  }
})

app.post('/api/auth/dev-bootstrap', bootstrapRateLimiter, async (req, res, next) => {
  try {
    const bootstrapKey = String(process.env.DEV_BOOTSTRAP_KEY || '').trim()
    const suppliedKey = String(req.body?.bootstrapKey || '').trim()
    if (!bootstrapKey || !suppliedKey || suppliedKey !== bootstrapKey) {
      return res.status(403).json({ message: 'Developer bootstrap is not authorized' })
    }

    const existing = await prisma.user.count({ where: { role: 'DEV' } })
    if (existing > 0 && process.env.DEV_BOOTSTRAP_ALLOW_REUSE !== 'true') {
      return res.status(409).json({ message: 'A developer account already exists' })
    }

    const name = String(req.body?.name || '').trim()
    const email = String(req.body?.email || '').trim().toLowerCase()
    const password = String(req.body?.password || '')
    if (name.length < 2 || !email.includes('@') || password.length < 8) {
      return res.status(400).json({ message: 'Name, valid email and password of at least 8 characters are required' })
    }
    if (await tenantContext.run({ role: 'DEV' }, () => prisma.user.findUnique({ where: { email }, select: { id: true } }))) {
      return res.status(409).json({ message: 'An account with this email already exists' })
    }

    const passwordHash = await bcrypt.hash(password, 12)
    const user = await prisma.user.create({
      data: { name, email, passwordHash, role: 'DEV', emailVerifiedAt: new Date(), mustChangePassword: true },
    })

    res.status(201).json({
      message: 'Developer account created successfully',
      token: signToken(user),
      user: { id: user.id, name: user.name, email: user.email, role: user.role, emailVerified: true },
    })
  } catch (error) {
    next(error)
  }
})

app.post('/api/auth/register', registrationRateLimiter, async (req, res, next) => {
  try {
    const { name, email, password, role = 'STAFF', inviteCode } = req.body
    const normalizedRole = String(role).toUpperCase()
    if (DEVELOPER_ONLY_MODE && normalizedRole !== 'DEV') return res.status(403).json({ message: 'New non-Developer registrations are temporarily disabled.' })

    if (!password) return res.status(400).json({ message: 'Password is required' })
    if (String(password).length < 8) return res.status(400).json({ message: 'Password must be at least 8 characters' })
    if (normalizedRole === 'ADMIN') return res.status(403).json({ message: 'Administrator accounts require an approved church application. Submit an application instead.' })
    if (normalizedRole !== 'STAFF') return res.status(400).json({ message: 'Only invited STAFF accounts can register here' })

    let registrationName = String(name || '').trim()
    let registrationEmail = String(email || '').trim().toLowerCase()
    let invitation = null
    const department = String(req.body?.department || '').trim() || null
    const position = String(req.body?.position || '').trim() || null

    if (normalizedRole === 'STAFF') {
      const code = String(inviteCode || '').trim().toUpperCase()
      if (!code) return res.status(400).json({ message: 'A staff code is required' })

      const codeHash = crypto.createHash('sha256').update(code).digest('hex')
      invitation = await prisma.staffInvitation.findFirst({
        where: { codeHash, usedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
        include: { church: { select: { isActive: true } } },
      })
      if (!invitation) return res.status(403).json({ message: 'Invalid, expired or already used staff code' })
      if (!invitation.church?.isActive) return res.status(403).json({ message: 'This church is currently inactive. Staff registration is paused until its administrator is reactivated.' })

      if (registrationName.length < 2 || registrationName.length > 80 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(registrationEmail)) {
        return res.status(400).json({ message: 'Enter your full name and a valid email address' })
      }
    } else {
      if (!registrationName || !registrationEmail) return res.status(400).json({ message: 'Name and email are required' })
    }

    if (await prisma.user.findUnique({ where: { email: registrationEmail } })) {
      return res.status(409).json({ message: 'An account with this email already exists' })
    }

    const passwordHash = await bcrypt.hash(String(password), 12)
    let user
    try {
      user = await prisma.$transaction(async tx => {
        if (invitation) {
          const church = await tx.church.findUnique({ where: { id: invitation.churchId }, select: { isActive: true } })
          if (!church?.isActive) {
            const error = new Error('This church is inactive. Staff registration is paused.')
            error.code = 'STAFF_CHURCH_INACTIVE'
            throw error
          }
          const consumed = await tx.staffInvitation.updateMany({
            where: { id: invitation.id, usedAt: null, expiresAt: { gt: new Date() } },
            data: { usedAt: new Date() },
          })
          if (consumed.count !== 1) {
            const error = new Error('This staff code has expired or has already been used')
            error.code = 'STAFF_INVITATION_UNAVAILABLE'
            throw error
          }
        }

        return tx.user.create({
          data: {
            name: registrationName,
            email: registrationEmail,
            passwordHash,
            role: normalizedRole,
            department: normalizedRole === 'STAFF' ? department : null,
            position: normalizedRole === 'STAFF' ? position : null,
            churchId: invitation.churchId,
            emailVerifiedAt: new Date(),
          },
        })
      }, { isolationLevel: 'Serializable' })
    } catch (error) {
      if (error?.code === 'STAFF_INVITATION_UNAVAILABLE') {
        return res.status(409).json({ message: error.message })
      }
      if (error?.code === 'STAFF_CHURCH_INACTIVE') return res.status(403).json({ message: error.message })
      if (error?.code === 'P2034') return res.status(409).json({ message: 'The church or invitation changed during registration. Please verify the code and try again.' })
      throw error
    }

    const safeUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      department: user.department,
      emailVerified: true,
    }

    res.status(201).json({
      message: 'Account created successfully.',
      token: signToken(user),
      user: safeUser,
    })
  } catch (error) {
    next(error)
  }
})

app.post('/api/auth/login', loginRateLimiter, async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase()
    const password = String(req.body.password || '')

    if (!email || !password) {
      return res.status(400).json({ message: 'Email and password are required' })
    }

    const user = await prisma.user.findUnique({ where: { email } })
    if (!user || user.deletedAt) return res.status(401).json({ message: 'Invalid email or password' })
    if (DEVELOPER_ONLY_MODE && user.role !== 'DEV') return res.status(403).json({ message: 'Living Bells is temporarily restricted to Developer accounts.' })
    if (!user.isActive) return res.status(401).json({ message: 'This account is inactive. Contact your administrator.' })
    const adminNeedsChurchSetup = user.role === 'ADMIN' && !user.churchId
    if (user.role !== 'DEV' && !user.churchId && !adminNeedsChurchSetup) return res.status(403).json({ message: 'This account is not assigned to a church. Contact support.' })
    if (user.role !== 'DEV' && user.churchId) {
      const church = await prisma.church.findUnique({ where: { id: user.churchId }, select: { isActive: true } })
      if (!church || !church.isActive) return res.status(403).json({ message: 'This church is currently inactive. Staff access will return when the church administrator is reactivated.' })
    }

    // The configured Render credential is valid only during first-time setup.
    // Once setup is complete, the database password hash is the sole source of truth.
    if (user.role === 'DEV') {
      const configuredEmail = String(process.env.DEV_ADMIN_EMAIL || '').trim().toLowerCase()
      const configuredPassword = String(process.env.DEV_ADMIN_PASSWORD || '')
      if (!configuredEmail || !configuredPassword || email !== configuredEmail) {
        return res.status(503).json({ message: 'Developer sign-in is not configured. Check the backend environment.' })
      }
      if (user.mustChangePassword) {
        const submitted = Buffer.from(password)
        const expected = Buffer.from(configuredPassword)
        const matches = submitted.length === expected.length && crypto.timingSafeEqual(submitted, expected)
        if (!matches) return res.status(401).json({ message: 'Invalid email or password' })
      } else if (!(await bcrypt.compare(password, user.passwordHash))) {
        return res.status(401).json({ message: 'Invalid email or password' })
      }
    } else if (!(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({ message: 'Invalid email or password' })
    }

    const flow = String(req.body?.flow || '')
    const selectedRole = String(req.body?.role || '').toUpperCase()
    if (flow !== 'lockscreen') {
      return res.status(403).json({ message: 'All accounts must use the shared lock screen.' })
    }
    if (user.role !== selectedRole || !['ADMIN', 'STAFF', 'DEV'].includes(selectedRole)) {
      return res.status(403).json({ message: 'The selected role does not match this account.' })
    }
    res.json({
      token: signToken(user),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        department: user.department,
        position: user.position,
        isActive: user.isActive,
        churchId: user.churchId,
        setupRequired: user.role === 'ADMIN' && !user.churchId,
        emailVerified: true,
        mustChangePassword: Boolean(user.mustChangePassword),
      },
    })
  } catch (error) {
    next(error)
  }
})

app.post('/api/auth/dev-recovery/request', async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase()
    const operatorKey = String(req.body?.operatorKey || '')
    const configuredKey = String(process.env.DEV_RECOVERY_OPERATOR_KEY || '')
    const suppliedKeyBuffer = Buffer.from(operatorKey)
    const configuredKeyBuffer = Buffer.from(configuredKey)
    const operatorAuthorized = Boolean(configuredKey && suppliedKeyBuffer.length === configuredKeyBuffer.length && crypto.timingSafeEqual(suppliedKeyBuffer, configuredKeyBuffer))
    if (!operatorAuthorized) return res.status(403).json({ message: 'Developer recovery is not authorized on this server. Contact the system operator.' })
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ message: 'Enter a valid developer email address.' })
    }

    const rateKey = `${req.ip || 'unknown'}:${email}`
    if (!allowRecoveryAction(devRecoveryRequestWindows, rateKey, 3, 15 * 60 * 1000)) {
      return res.status(429).json({ message: 'Too many recovery requests. Please wait 15 minutes before trying again.' })
    }
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true, role: true, isActive: true } })
    // Keep the response identical for unknown, inactive and non-developer accounts.
    if (user?.role === 'DEV' && user.isActive) {
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0')
      const codeHash = crypto.createHash('sha256').update(`${user.id}:${code}`).digest('hex')
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000)
      await prisma.user.update({
        where: { id: user.id },
        data: { resetTokenHash: codeHash, resetTokenExpiresAt: expiresAt },
      })
      res.json({ message: 'Recovery code generated. It expires in 10 minutes and can be used once.', recoveryCode: code })
    }
    if (!res.headersSent) res.json({ message: 'If the Developer account exists, a recovery code was generated.' })
  } catch (error) { next(error) }
})

app.post('/api/auth/dev-recovery/confirm', async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase()
    const code = String(req.body?.code || '').trim()
    const newPassword = String(req.body?.newPassword || '')
    if (!email || !/^\d{6}$/.test(code) || newPassword.length < 10) {
      return res.status(400).json({ message: 'Enter the six-digit code and a new password of at least 10 characters.' })
    }

    const user = await prisma.user.findUnique({ where: { email } })
    if (!user || user.role !== 'DEV' || !user.isActive || !user.resetTokenHash || !user.resetTokenExpiresAt || user.resetTokenExpiresAt <= new Date()) {
      return res.status(403).json({ message: 'The recovery code is invalid or expired. Request a new code.' })
    }
    const attemptKey = `${req.ip || 'unknown'}:${user.id}`
    if (!allowRecoveryAction(devRecoveryAttemptWindows, attemptKey, 5, 10 * 60 * 1000)) {
      return res.status(429).json({ message: 'Too many incorrect recovery attempts. Request a new code later.' })
    }
    const suppliedHash = crypto.createHash('sha256').update(`${user.id}:${code}`).digest()
    const storedHash = Buffer.from(user.resetTokenHash, 'hex')
    if (storedHash.length !== suppliedHash.length || !crypto.timingSafeEqual(storedHash, suppliedHash)) {
      return res.status(403).json({ message: 'The recovery code is invalid or expired. Request a new code.' })
    }

    const passwordHash = await bcrypt.hash(newPassword, 12)
    const updated = await prisma.$transaction(async tx => {
      const consumed = await tx.user.updateMany({
        where: { id: user.id, role: 'DEV', resetTokenHash: user.resetTokenHash, resetTokenExpiresAt: { gt: new Date() } },
        data: { resetTokenHash: null, resetTokenExpiresAt: null },
      })
      if (consumed.count !== 1) {
        const error = new Error('The recovery code is invalid or expired. Request a new code.')
        error.code = 'DEV_RECOVERY_UNAVAILABLE'
        throw error
      }
      return tx.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          mustChangePassword: false,
          devRecoveryKeyEncrypted: null,
          devRecoveryKeyNonce: null,
          devRecoveryKeyCreatedAt: null,
        },
      })
    })
    res.json({
      message: 'Developer password reset successfully.',
      token: signToken(updated),
      user: { id: updated.id, name: updated.name, email: updated.email, role: updated.role, emailVerified: true, mustChangePassword: false },
    })
  } catch (error) {
    if (error?.code === 'DEV_RECOVERY_UNAVAILABLE') return res.status(403).json({ message: error.message })
    next(error)
  }
})

app.post('/api/auth/dev-recover', async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase()
    const recoveryKey = String(req.body?.recoveryKey || '').trim()
    const recoverySecret = String(req.body?.recoverySecret || '')
    const newPassword = String(req.body?.newPassword || '')
    if (!email || (!recoveryKey && !recoverySecret) || newPassword.length < 8) return res.status(400).json({ message: 'Email, recovery key and a password of at least 8 characters are required' })
    const user = await prisma.user.findUnique({ where: { email } })
    if (!user || user.role !== 'DEV') return res.status(404).json({ message: 'Developer account not found' })

    let verified = false
    if (recoveryKey && user.devRecoveryKeyEncrypted && user.devRecoveryKeyNonce) {
      try {
        const storedKey = decryptRecoveryKey(user.devRecoveryKeyEncrypted, user.devRecoveryKeyNonce)
        const left = Buffer.from(storedKey)
        const right = Buffer.from(recoveryKey)
        verified = left.length === right.length && crypto.timingSafeEqual(left, right)
      } catch {}
    }
    if (!verified && DEV_RECOVERY_SECRET && recoverySecret === DEV_RECOVERY_SECRET) verified = true
    if (!verified) return res.status(403).json({ message: 'Developer recovery verification failed' })

    const passwordHash = await bcrypt.hash(newPassword, 12)
    const updated = await prisma.user.update({ where: { id: user.id }, data: { passwordHash, mustChangePassword: false, isActive: true } })
    res.json({ message: 'Developer password reset successfully', token: signToken(updated), user: { id: updated.id, name: updated.name, email: updated.email, role: updated.role, emailVerified: true, mustChangePassword: false } })
  } catch (error) { next(error) }
})


app.post('/api/church/onboarding', authenticate, async (req, res, next) => {
  try {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ message: 'Only the church administrator can complete church registration.' })
    if (req.user.churchId) return res.status(409).json({ message: 'This administrator already owns a registered church.' })
    const name = String(req.body?.name || '').trim()
    const denomination = String(req.body?.denomination || '').trim()
    const address = String(req.body?.address || '').trim()
    const contactEmail = String(req.body?.contactEmail || req.user.email || '').trim().toLowerCase()
    const phone = String(req.body?.phone || '').trim()
    if (name.length < 2 || name.length > 120) return res.status(400).json({ message: 'Church name must be between 2 and 120 characters.' })
    if (denomination.length > 120 || address.length > 240 || phone.length > 40) return res.status(400).json({ message: 'One or more church details are too long.' })
    if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) return res.status(400).json({ message: 'Enter a valid church contact email.' })
    const result = await prisma.$transaction(async tx => {
      const admin = await tx.user.findFirst({ where: { id: Number(req.user.sub), role: 'ADMIN', churchId: null, isActive: true, deletedAt: null }, select: { id: true, email: true } })
      if (!admin) { const error = new Error('Church registration has already been completed or this account is unavailable.'); error.code = 'CHURCH_SETUP_CONFLICT'; throw error }
      const church = await tx.church.create({ data: { name, denomination: denomination || null, address: address || null, contactEmail: contactEmail || admin.email, phone: phone || null, isActive: true } })
      const assigned = await tx.user.updateMany({
        where: { id: admin.id, role: 'ADMIN', churchId: null, isActive: true, deletedAt: null },
        data: { churchId: church.id },
      })
      if (assigned.count !== 1) {
        const error = new Error('Church registration has already been completed or this account is unavailable.')
        error.code = 'CHURCH_SETUP_CONFLICT'
        throw error
      }
      const updatedAdmin = await tx.user.findUnique({
        where: { id: admin.id },
        select: { id: true, name: true, email: true, role: true, churchId: true, isActive: true },
      })
      return { church, admin: updatedAdmin }
    })
    res.status(201).json({ message: 'Church registration completed.', church: result.church, user: { ...result.admin, setupRequired: false, emailVerified: true } })
  } catch (error) {
    if (error?.code === 'CHURCH_SETUP_CONFLICT') return res.status(409).json({ message: error.message })
    next(error)
  }
})

app.get('/api/church/profile', authenticate, async (req, res, next) => {
  try {
    if (!req.user.churchId) return res.status(403).json({ message: 'This account is not assigned to a church.' })
    const church = await prisma.church.findUnique({
      where: { id: Number(req.user.churchId) },
      select: { id: true, name: true, logoDataUrl: true, denomination: true, address: true, contactEmail: true, phone: true },
    })
    if (!church) return res.status(404).json({ message: 'Church profile not found.' })
    res.json(church)
  } catch (error) { next(error) }
})

app.patch('/api/church/profile', authenticate, async (req, res, next) => {
  try {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ message: 'Only your church administrator can update the church profile.' })
    if (!req.user.churchId) return res.status(403).json({ message: 'This account is not assigned to a church.' })
    const name = String(req.body?.name ?? '').trim()
    const logoDataUrl = req.body?.logoDataUrl
    if (name.length < 2 || name.length > 120) return res.status(400).json({ message: 'Church name must be between 2 and 120 characters.' })
    if (logoDataUrl !== undefined && logoDataUrl !== null && logoDataUrl !== '') {
      if (typeof logoDataUrl !== 'string' || logoDataUrl.length > 700000 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(logoDataUrl)) {
        return res.status(400).json({ message: 'Upload a PNG, JPG or WebP logo smaller than 500 KB.' })
      }
    }
    const church = await prisma.church.update({
      where: { id: Number(req.user.churchId) },
      data: { name, ...(logoDataUrl !== undefined ? { logoDataUrl: logoDataUrl || null } : {}) },
      select: { id: true, name: true, logoDataUrl: true, denomination: true, address: true, contactEmail: true, phone: true },
    })
    res.json(church)
  } catch (error) {
    if (error?.code === 'P2025') return res.status(404).json({ message: 'Church profile not found.' })
    next(error)
  }
})

app.get('/api/auth/me', authenticate, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: Number(req.user.sub) },
      select: { id: true, name: true, email: true, role: true, department: true, mustChangePassword: true, churchId: true },
    })
    if (!user) return res.status(401).json({ message: 'User account not found' })
    res.json({ ...user, setupRequired: user.role === 'ADMIN' && !user.churchId, emailVerified: true })
  } catch (error) {
    next(error)
  }
})

app.patch('/api/auth/me', authenticate, async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim()
    if (name.length < 2 || name.length > 80) {
      return res.status(400).json({ message: 'Username must be between 2 and 80 characters' })
    }

    const user = await prisma.user.update({
      where: { id: Number(req.user.sub) },
      data: { name },
      select: { id: true, name: true, email: true, role: true },
    })

    res.json({ ...user, emailVerified: true })
  } catch (error) {
    if (error?.code === 'P2025') return res.status(404).json({ message: 'User account not found' })
    next(error)
  }
})


app.post('/api/church-applications', async (req, res, next) => {
  try {
    const churchName = String(req.body?.churchName || '').trim()
    const applicantName = String(req.body?.applicantName || '').trim()
    const applicantEmail = String(req.body?.applicantEmail || '').trim().toLowerCase()
    const denomination = String(req.body?.denomination || '').trim() || null
    const address = String(req.body?.address || '').trim() || null
    const phone = String(req.body?.phone || '').trim() || null
    if (churchName.length < 2 || churchName.length > 160 || applicantName.length < 2 || applicantName.length > 80 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(applicantEmail)) {
      return res.status(400).json({ message: 'Enter a church name, your name, and a valid contact email. Please check the fields and try again.' })
    }
    if (denomination?.length > 120 || address?.length > 240 || phone?.length > 40) {
      return res.status(400).json({ message: 'One or more church details are too long. Please shorten them and try again.' })
    }
    if (await prisma.user.findUnique({ where: { email: applicantEmail }, select: { id: true } })) {
      return res.status(409).json({ message: 'This email already has a Living Bells account. Sign in with that account or use a different email address.' })
    }
    const recent = await prisma.churchApplication.findFirst({
      where: { applicantEmail, status: { in: ['PENDING', 'NEEDS_INFO', 'APPROVED', 'ACTIVATED'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, createdAt: true },
    })
    if (recent) return res.status(409).json({ message: 'An application for this email is already being reviewed or awaiting activation. Check your email or contact Living Bells support.', application: recent })

    const policy = await prisma.platformSetting.findUnique({ where: { key: 'CHURCH_REGISTRATION_AUTO_APPROVE' }, select: { value: true } })
    const autoApprove = policy?.value === true
    if (autoApprove && IS_PRODUCTION && (!RESEND_API_KEY || !RESEND_FROM_EMAIL)) {
      return res.status(503).json({ message: 'Automatic approval is temporarily unavailable because activation email delivery is not configured. Please try again later or contact Living Bells support.' })
    }

    const application = await prisma.churchApplication.create({
      data: { churchName, applicantName, applicantEmail, denomination, address, phone },
      select: { id: true, churchName: true, applicantName: true, applicantEmail: true, status: true, createdAt: true },
    })

    let generatedLink = null
    let activationEmailSent = false
    let finalApplication = application
    if (autoApprove) {
      const rawToken = crypto.randomBytes(32).toString('base64url')
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
      const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000)
      finalApplication = await prisma.$transaction(async tx => {
        const church = await tx.church.create({
          data: { name: churchName, denomination, address, contactEmail: applicantEmail, phone },
        })
        const claimed = await tx.churchApplication.updateMany({
          where: { id: application.id, status: 'PENDING' },
          data: { status: 'APPROVED', reviewNote: 'Automatically approved by the platform registration policy.', reviewedAt: new Date(), churchId: church.id, activationTokenHash: tokenHash, activationExpiresAt: expiresAt },
        })
        if (claimed.count !== 1) {
          const conflict = new Error('The application changed before it could be approved. Please submit again or contact support.')
          conflict.code = 'APPLICATION_APPROVAL_CONFLICT'
          throw conflict
        }
        return tx.churchApplication.findUnique({ where: { id: application.id }, select: { id: true, churchName: true, applicantName: true, applicantEmail: true, status: true, createdAt: true, activationExpiresAt: true, churchId: true } })
      })
      generatedLink = `${APP_BASE_URL}/#churchActivation=${encodeURIComponent(rawToken)}`
    }

    const developers = await prisma.user.findMany({ where: { role: 'DEV', isActive: true }, select: { id: true, email: true } })
    if (developers.length) await prisma.notification.createMany({
      data: developers.map(user => ({
        userId: user.id,
        type: 'CHURCH_APPLICATION',
        title: autoApprove ? 'Church automatically approved' : 'New church application',
        message: autoApprove
          ? `${churchName} was automatically approved. Administrator activation is pending.`
          : `${churchName} submitted a church registration application.`,
        metadata: { applicationId: application.id, action: 'review-church-application', autoApproved: autoApprove },
      })),
    })

    if (autoApprove) {
      try {
        activationEmailSent = await sendPlatformEmail({
          to: applicantEmail,
          subject: `Activate ${churchName} on Living Bells`,
          text: `Hello ${applicantName}, your church application has been automatically approved. Use this one-time link within 72 hours to verify your email and set your church administrator password: ${generatedLink}`,
          html: `<p>Hello ${escapeEmailHtml(applicantName)},</p><p>Your application for <strong>${escapeEmailHtml(churchName)}</strong> has been automatically approved.</p><p><a href="${generatedLink}">Activate your Church Admin account</a></p><p>This one-time link expires in 72 hours. Your account is not active until you complete activation.</p>`,
        })
      } catch {
        activationEmailSent = false
      }
      if (!activationEmailSent && developers.length) {
        await prisma.notification.createMany({
          data: developers.map(user => ({
            userId: user.id,
            type: 'CHURCH_APPLICATION',
            title: 'Activation email needs attention',
            message: `Automatic approval succeeded for ${churchName}, but the activation email could not be sent. Resend it from the church applications queue.`,
            metadata: { applicationId: application.id, action: 'resend-church-activation' },
          })),
        })
      }
      await Promise.allSettled(developers.map(user => sendPlatformEmail({
        to: user.email,
        subject: autoApprove && !activationEmailSent ? 'Living Bells activation email needs attention' : 'Church registration automatically approved',
        text: autoApprove && !activationEmailSent
          ? `${churchName} was automatically approved, but its activation email could not be delivered. Review application #${application.id} in the Developer Console and resend activation.`
          : `${churchName} was automatically approved. Review application #${application.id} in the Developer Console if needed.`,
        html: autoApprove && !activationEmailSent
          ? `<p><strong>${escapeEmailHtml(churchName)}</strong> was automatically approved, but its activation email could not be delivered. Review application #${application.id} and resend activation.</p>`
          : `<p><strong>${escapeEmailHtml(churchName)}</strong> was automatically approved. Review application #${application.id} in the Developer Console if needed.</p>`,
      })))
      return res.status(201).json({
        message: activationEmailSent
          ? 'Your church registration was automatically approved. Check your email for a one-time activation link; your admin account becomes active after you set your password.'
          : 'Your church registration was automatically approved, but the activation email could not be sent. Please contact Living Bells support for help activating your account.',
        application: finalApplication,
        emailDeliveryFailed: !activationEmailSent,
        activationLink: !IS_PRODUCTION && !activationEmailSent ? generatedLink : null,
      })
    }

    await Promise.allSettled([
      ...developers.map(user => sendPlatformEmail({
        to: user.email,
        subject: 'New Living Bells church application',
        text: `${churchName} submitted an application. Sign in to the Living Bells Developer Console to review application #${application.id}.`,
        html: `<p><strong>${escapeEmailHtml(churchName)}</strong> submitted a church application.</p><p>Sign in to the Living Bells Developer Console to review application #${application.id}.</p>`,
      })),
      sendPlatformEmail({
        to: applicantEmail,
        subject: 'Living Bells received your church application',
        text: `Hello ${applicantName}, we received the application for ${churchName}. It is pending developer review; no administrator account is active yet.`,
        html: `<p>Hello ${escapeEmailHtml(applicantName)},</p><p>We received the application for <strong>${escapeEmailHtml(churchName)}</strong>. It is pending developer review; no administrator account is active yet.</p>`,
      }),
    ])
    res.status(201).json({ message: 'Application submitted successfully and is awaiting developer review. You will be notified when a decision is made.', application: finalApplication })
  } catch (error) {
    if (error?.code === 'APPLICATION_APPROVAL_CONFLICT') return res.status(409).json({ message: error.message })
    next(error)
  }
})

app.post('/api/church-applications/activate', activationRateLimiter, async (req, res, next) => {
  try {
    const token = String(req.body?.token || '').trim()
    const password = String(req.body?.password || '')
    if (!token || password.length < 8) return res.status(400).json({ message: 'A valid activation link and password of at least 8 characters are required.' })
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex')
    const application = await prisma.churchApplication.findFirst({
      where: { activationTokenHash: tokenHash, status: 'APPROVED', activationExpiresAt: { gt: new Date() }, activatedAt: null },
    })
    if (!application || !application.churchId) return res.status(400).json({ message: 'This activation link is invalid, expired or already used. Contact Living Bells support.' })
    if (await prisma.user.findUnique({ where: { email: application.applicantEmail }, select: { id: true } })) {
      return res.status(409).json({ message: 'An account already exists for this email. Contact support to resolve the application.' })
    }
    const passwordHash = await bcrypt.hash(password, 12)
    const result = await prisma.$transaction(async tx => {
      const consumed = await tx.churchApplication.updateMany({
        where: { id: application.id, status: 'APPROVED', activationTokenHash: tokenHash, activationExpiresAt: { gt: new Date() }, activatedAt: null },
        data: { status: 'ACTIVATED', activatedAt: new Date(), activationTokenHash: null, activationExpiresAt: null },
      })
      if (consumed.count !== 1) {
        const conflict = new Error('This activation link has already been used or expired.')
        conflict.code = 'ACTIVATION_ALREADY_USED'
        throw conflict
      }
      return tx.user.create({
        data: { name: application.applicantName, email: application.applicantEmail, passwordHash, role: 'ADMIN', churchId: application.churchId, emailVerifiedAt: new Date() },
      })
    })
    res.status(201).json({
      message: 'Church administrator account activated. You can now sign in.',
      user: { id: result.id, name: result.name, email: result.email, role: result.role, churchId: result.churchId, emailVerified: true },
    })
  } catch (error) {
    if (error?.code === 'ACTIVATION_ALREADY_USED') return res.status(409).json({ message: error.message })
    if (error?.code === 'P2002') return res.status(409).json({ message: 'An account already exists for this email. Contact support to resolve the application.' })
    next(error)
  }
})

app.use('/api', authenticate)

app.post('/api/dev/security/initial-password', authenticate, requireDev, async (req, res, next) => {
  try {
    const newPassword = String(req.body?.newPassword || '')
    if (newPassword.length < 8) return res.status(400).json({ message: 'New password must be at least 8 characters' })
    const user = await prisma.user.findUnique({ where: { id: Number(req.user.sub) } })
    if (!user) return res.status(404).json({ message: 'Developer account not found' })
    if (!user.mustChangePassword) return res.status(409).json({ message: 'Initial developer password setup has already been completed' })
    const passwordHash = await bcrypt.hash(newPassword, 12)
    const recovery = await getOrCreateDevRecoveryKey(user)
    const updated = await prisma.user.update({ where: { id: user.id }, data: { passwordHash, mustChangePassword: false } })
    if (recovery.created) await createDevRecoveryNotification(user.id)
    res.json({ message: 'Developer password setup completed', recoveryKey: recovery.key, token: signToken(updated), user: { id: updated.id, name: updated.name, email: updated.email, role: updated.role, emailVerified: true, mustChangePassword: false } })
  } catch (error) { next(error) }
})

app.get('/api/dev/security/recovery-key', requireDevReady, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: Number(req.user.sub) }, select: { id: true, devRecoveryKeyEncrypted: true, devRecoveryKeyNonce: true } })
    if (!user) return res.status(404).json({ message: 'Developer account not found' })
    const recovery = await getOrCreateDevRecoveryKey(user)
    if (recovery.created) await createDevRecoveryNotification(user.id)
    res.json({ recoveryKey: recovery.key })
  } catch (error) { next(error) }
})

app.get('/api/notifications', async (req, res, next) => {
  try {
    const notifications = await prisma.notification.findMany({ where: { userId: currentUserId(req) }, orderBy: { createdAt: 'desc' }, take: 50 })
    res.json(notifications)
  } catch (error) { next(error) }
})

app.patch('/api/notifications/:id/read', async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    const notification = await prisma.notification.updateMany({ where: { id, userId: currentUserId(req) }, data: { readAt: new Date() } })
    if (!notification.count) return res.status(404).json({ message: 'Notification not found' })
    res.json({ message: 'Notification marked as read' })
  } catch (error) { next(error) }
})

app.patch('/api/auth/password', async (req, res, next) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '')
    const newPassword = String(req.body?.newPassword || '')
    if (newPassword.length < 8) return res.status(400).json({ message: 'New password must be at least 8 characters' })
    const user = await prisma.user.findUnique({ where: { id: currentUserId(req) } })
    if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) return res.status(401).json({ message: 'Current password is incorrect' })
    const passwordHash = await bcrypt.hash(newPassword, 12)
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash } })
    res.json({ message: 'Password changed successfully' })
  } catch (error) { next(error) }
})

app.patch('/api/dev/security/password', requireDevReady, async (req, res, next) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '')
    const newPassword = String(req.body?.newPassword || '')
    if (newPassword.length < 8) return res.status(400).json({ message: 'New password must be at least 8 characters' })
    const user = await prisma.user.findUnique({ where: { id: Number(req.user.sub) } })
    if (!user || user.role !== 'DEV') return res.status(404).json({ message: 'Developer account not found' })
    if (!(await bcrypt.compare(currentPassword, user.passwordHash))) {
      return res.status(401).json({ message: 'Current password is incorrect' })
    }
    const passwordHash = await bcrypt.hash(newPassword, 12)
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash } })
    res.json({ message: 'Developer password changed successfully' })
  } catch (error) { next(error) }
})

app.get('/api/dev/churches', requireDevReady, async (req, res, next) => {
  try {
    const includeInactive = req.query.includeInactive === 'true'
    const churches = await prisma.church.findMany({
      where: includeInactive ? {} : { isActive: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, isActive: true, createdAt: true },
    })
    res.set('Cache-Control', 'no-store')
    res.json(churches)
  } catch (error) { next(error) }
})

app.get('/api/dev/admins', requireDevReady, async (_req, res, next) => {
  try {
    const admins = await prisma.user.findMany({
      where: { role: 'ADMIN', deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, email: true, churchId: true, isActive: true, createdAt: true, church: { select: { name: true } } },
    })
    res.json(admins)
  } catch (error) { next(error) }
})

app.post('/api/dev/admins', requireDevReady, async (req, res, next) => {
  try {
    if (DEVELOPER_ONLY_MODE) return res.status(403).json({ message: 'Admin creation is disabled while Developer-only mode is active.' })
    const name = String(req.body?.name || '').trim()
    const email = String(req.body?.email || '').trim().toLowerCase()
    const password = String(req.body?.password || '')
    if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8) return res.status(400).json({ message: 'Administrator name, valid email and a password of at least 8 characters are required.' })
    if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) return res.status(409).json({ message: 'An account with this email already exists' })
    const passwordHash = await bcrypt.hash(password, 12)
    const admin = await prisma.user.create({
      data: { name, email, passwordHash, role: 'ADMIN', churchId: null, emailVerifiedAt: new Date(), isActive: true },
      select: { id: true, name: true, email: true, role: true, churchId: true, isActive: true, createdAt: true },
    })
    res.status(201).json({ ...admin, setupRequired: true, message: 'Admin credentials created. Church registration is required on first login.' })
  } catch (error) { next(error) }
})

app.patch('/api/dev/admins/:id/status', requireDevReady, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    const isActive = req.body?.isActive
    if (!Number.isInteger(id) || id < 1 || typeof isActive !== 'boolean') {
      return res.status(400).json({ message: 'A valid administrator id and active status are required.' })
    }
    const admin = await prisma.user.findFirst({
      where: { id, role: 'ADMIN', deletedAt: null },
      select: { id: true, churchId: true, isActive: true },
    })
    if (!admin) return res.status(404).json({ message: 'Administrator account not found.' })
    if (!admin.churchId) return res.status(409).json({ message: 'This administrator has no church ownership assignment.' })
    await prisma.$transaction(async tx => {
      const church = await tx.church.findUnique({ where: { id: admin.churchId }, select: { id: true } })
      if (!church) throw new Error('The administrator church could not be found.')
      await tx.user.update({ where: { id }, data: { isActive } })
      await tx.church.update({ where: { id: admin.churchId }, data: { isActive } })
    })
    res.json({
      message: isActive
        ? 'Administrator reactivated. The church is active again and eligible staff can sign in.'
        : 'Administrator deactivated. The church and all staff access are now suspended; records are preserved.',
      isActive,
      churchId: admin.churchId,
    })
  } catch (error) { next(error) }
})

app.delete('/api/dev/admins/:id', requireDevReady, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid administrator id' })
    const admin = await prisma.user.findFirst({ where: { id, role: 'ADMIN', deletedAt: null }, select: { id: true, churchId: true } })
    if (!admin) return res.status(404).json({ message: 'Administrator account not found' })
    // One unknown random credential is safe to reuse as the replacement hash
    // for every retired account. Hash once, before the transaction, regardless
    // of church size.
    const retirementPasswordHash = await bcrypt.hash(crypto.randomBytes(48).toString('hex'), 12)
    try {
      await prisma.$transaction(async tx => {
        const deletedAt = new Date()
        await retireUserAccount(tx, { id, role: 'ADMIN', passwordHash: retirementPasswordHash, deletedAt })
        if (admin.churchId) {
          const deactivated = await tx.church.updateMany({
            where: { id: admin.churchId, isActive: true },
            data: { isActive: false },
          })
          if (deactivated.count !== 1) throw new Error('The administrator church is already inactive or unavailable.')
          // Query after deactivation so the transaction retires every staff
          // account that existed at the point the church was closed.
          const churchStaff = await tx.user.findMany({
            where: { role: 'STAFF', churchId: admin.churchId, deletedAt: null },
            select: { id: true },
          })
          for (const member of churchStaff) {
            await retireUserAccount(tx, { id: member.id, role: 'STAFF', passwordHash: retirementPasswordHash, deletedAt })
          }
        }
      }, { timeout: 30000, isolationLevel: 'Serializable' })
    } catch (error) {
      if (error?.code === 'ACCOUNT_NOT_FOUND') return res.status(409).json({ message: 'The administrator or one of its staff accounts changed during deletion. Refresh and retry.' })
      if (error?.code === 'P2034') return res.status(409).json({ message: 'Church registration or account activity changed during deletion. Refresh and retry.' })
      throw error
    }
    res.json({ message: 'Administrator account deleted. Its church is deactivated and all staff accounts are retired; historical church records are preserved.' })
  } catch (error) {
    next(error)
  }
})

app.get('/api/dev/developers', requireDevReady, async (_req, res, next) => {
  try {
    const developers = await prisma.user.findMany({
      where: { role: 'DEV' },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, email: true, isActive: true, createdAt: true },
    })
    res.json(developers)
  } catch (error) { next(error) }
})

app.post('/api/dev/developers', requireDevReady, async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim()
    const email = String(req.body?.email || '').trim().toLowerCase()
    const password = String(req.body?.password || '')
    if (name.length < 2 || !email.includes('@') || password.length < 8) {
      return res.status(400).json({ message: 'Name, valid email and password of at least 8 characters are required' })
    }
    if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
      return res.status(409).json({ message: 'An account with this email already exists' })
    }
    const passwordHash = await bcrypt.hash(password, 12)
    const developer = await prisma.user.create({
      data: { name, email, passwordHash, role: 'DEV', emailVerifiedAt: new Date(), mustChangePassword: true },
      select: { id: true, name: true, email: true, role: true, isActive: true, createdAt: true, mustChangePassword: true },
    })
    res.status(201).json(developer)
  } catch (error) { next(error) }
})

app.get('/api/dev/overview', requireDevReady, async (req, res, next) => {
  try {
    const [total, active, staff, admins, developers, activities, attendance, finances, weeklyReports, pendingInvitations, latestReport] = await Promise.all([
      prisma.user.count({ where: { deletedAt: null } }),
      prisma.user.count({ where: { isActive: true, deletedAt: null } }),
      prisma.user.count({ where: { role: 'STAFF', deletedAt: null } }),
      prisma.user.count({ where: { role: 'ADMIN', deletedAt: null } }),
      prisma.user.count({ where: { role: 'DEV', deletedAt: null } }),
      prisma.activity.count(),
      prisma.attendance.count(),
      prisma.financialRecord.count(),
      prisma.weeklyReport.count(),
      prisma.staffInvitation.count({ where: { usedAt: null, expiresAt: { gt: new Date() }, ...(req.user.role === 'DEV' ? {} : { churchId: req.user.churchId }) } }),
      prisma.weeklyReport.findFirst({ orderBy: { reportDate: 'desc' }, select: { reportDate: true, updatedAt: true } }),
    ])

    res.set('Cache-Control', 'no-store')
    res.json({
      users: { total, active, staff, admins, developers },
      pendingInvitations,
      records: { activities, attendance, finances, weeklyReports },
      latestReport,
      source: 'database',
    })
  } catch (error) {
    next(error)
  }
})

app.post('/api/dev/security/deactivate-non-developers', requireDevReady, async (_req, res, next) => {
  try {
    const deactivatedAt = new Date()
    const result = await prisma.$transaction(async tx => {
      const users = await tx.user.updateMany({
        where: { role: { not: 'DEV' }, isActive: true },
        data: { isActive: false },
      })
      const developersReactivated = await tx.user.updateMany({
        where: { role: 'DEV', deletedAt: null, isActive: false },
        data: { isActive: true },
      })
      const churches = await tx.church.updateMany({
        where: { isActive: true },
        data: { isActive: false },
      })
      const invitations = await tx.staffInvitation.updateMany({
        where: { usedAt: null, expiresAt: { gt: deactivatedAt } },
        data: { expiresAt: deactivatedAt },
      })
      const developers = await tx.user.count({ where: { role: 'DEV', isActive: true, deletedAt: null } })
      const remainingActiveNonDevelopers = await tx.user.count({
        where: { role: { not: 'DEV' }, isActive: true, deletedAt: null },
      })
      const remainingActiveChurches = await tx.church.count({ where: { isActive: true } })
      if (remainingActiveNonDevelopers !== 0 || remainingActiveChurches !== 0) {
        throw new Error('Developer-only lockdown verification failed; transaction rolled back.')
      }
      return { usersDeactivated: users.count, developersReactivated: developersReactivated.count, churchesDeactivated: churches.count, invitationsInvalidated: invitations.count, activeDevelopers: developers }
    }, { timeout: 30000, isolationLevel: 'Serializable' })
    res.set('Cache-Control', 'no-store')
    res.json({
      success: true,
      message: 'All non-Developer accounts and churches are inactive. Historical records are preserved.',
      ...result,
      developerOnlyMode: DEVELOPER_ONLY_MODE,
    })
  } catch (error) { next(error) }
})

app.get('/api/dev/users', requireDevReady, async (_req, res, next) => {
  try {
    const users = await prisma.user.findMany({
      where: { deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, name: true, email: true, role: true, churchId: true, department: true,
        position: true, isActive: true, createdAt: true,
      },
    })
    res.set('Cache-Control', 'no-store')
    res.json({
      users,
      counts: {
        total: users.length,
        active: users.filter(user => user.isActive).length,
        admins: users.filter(user => user.role === 'ADMIN').length,
        staff: users.filter(user => user.role === 'STAFF').length,
        developers: users.filter(user => user.role === 'DEV').length,
      },
      source: 'database',
    })
  } catch (error) {
    next(error)
  }
})

const OPTION_KINDS = ['ACTIVITY', 'ATTENDANCE', 'FINANCE_INCOME', 'FINANCE_EXPENSE']

app.get('/api/options', async (req, res, next) => {
  try {
    const kind = String(req.query.kind || '').trim().toUpperCase()
    const where = kind ? { kind } : {}
    if (kind && !OPTION_KINDS.includes(kind)) return res.status(400).json({ message: 'Invalid option kind' })
    const options = await prisma.configOption.findMany({ where, orderBy: { name: 'asc' } })
    res.json(options)
  } catch (error) { next(error) }
})

app.post('/api/options', requireStaff, async (req, res, next) => {
  try {
    const kind = String(req.body?.kind || '').trim().toUpperCase()
    const name = String(req.body?.name || '').trim()
    if (!OPTION_KINDS.includes(kind)) return res.status(400).json({ message: 'Invalid option kind' })
    if (name.length < 2 || name.length > 100) return res.status(400).json({ message: 'Option name must be between 2 and 100 characters' })

    const option = await prisma.configOption.create({
      data: { kind, name, createdById: currentUserId(req) },
    })
    res.status(201).json(option)
  } catch (error) {
    if (error?.code === 'P2002') return res.status(409).json({ message: 'That option already exists' })
    next(error)
  }
})
app.delete('/api/options/:id', requireStaff, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid option id' })
    const option = await prisma.configOption.findUnique({ where: { id } })
    if (!option) return res.status(404).json({ message: 'Option not found' })
    await prisma.configOption.delete({ where: { id } })
    res.json({ message: 'Option deleted', id })
  } catch (error) {
    if (error?.code === 'P2025') return res.status(404).json({ message: 'Option not found' })
    next(error)
  }
})


function currentChurchDate(){
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Lagos',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date())
  const map=Object.fromEntries(parts.filter(p=>p.type!=='literal').map(p=>[p.type,p.value]))
  return new Date(Date.UTC(Number(map.year),Number(map.month)-1,Number(map.day)))
}
function normalizeDay(value){
  const d=new Date(value)
  if(Number.isNaN(d.getTime())) return null
  const normalized=new Date(0)
  normalized.setUTCHours(0,0,0,0)
  normalized.setUTCFullYear(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate())
  return normalized
}
async function findReportingWeekForDate(value, churchId){
  const day=normalizeDay(value)
  const ownerChurchId=Number(churchId)
  if(!day||!Number.isInteger(ownerChurchId)||ownerChurchId<1) return null

  // Resolve a date only inside its church's calendar. ReportingWeek.monthId
  // is the canonical link to ReportingMonth (churchId + year + month).
  return prisma.reportingWeek.findFirst({
    where:{
      churchId:ownerChurchId,
      startDate:{lte:day},
      endDate:{gte:day},
      month:{churchId:ownerChurchId},
    },
    include:{month:true},
    orderBy:{id:'desc'},
  })
}
function monthDays(year,month){
  return new Date(Date.UTC(year,month,0)).getUTCDate()
}
async function validateReportingWeekRange({year,month,weekNumber,startDate,endDate,churchId,excludeId=null}){
  const start=normalizeDay(startDate), end=normalizeDay(endDate)
  // The week belongs to the reporting month in which it ends. Derive that
  // owner from the dates on the server instead of trusting a potentially stale
  // month/year value from the form.
  const ownerPeriod=reportingPeriodFromEndDate(end)
  const ownerYear=ownerPeriod?.year ?? year
  const ownerMonth=ownerPeriod?.month ?? month
  const dateError=validateReportingWeekDates({year:ownerYear,month:ownerMonth,weekNumber,startDate,endDate})
  if(dateError) return dateError

  // Validate against the actual date range instead of loading a month first.
  // This makes the calendar explicitly date-driven and prevents a historical
  // week from being compared with a week from another year.
  const overlappingWeek=await prisma.reportingWeek.findFirst({
    where:{
      churchId:Number(churchId),
      ...(excludeId ? {id:{not:excludeId}} : {}),
      startDate:{lte:end},
      endDate:{gte:start},
    },
    select:{
      id:true,
      weekNumber:true,
      startDate:true,
      endDate:true,
      month:{select:{year:true,month:true}},
    },
  })

  if(overlappingWeek){
    const conflictYear=overlappingWeek.month.year
    const conflictMonth=String(overlappingWeek.month.month).padStart(2,'0')
    return `This date range overlaps Week ${overlappingWeek.weekNumber} (${conflictYear}-${conflictMonth})`
  }

  // Week numbers are scoped to the exact year + month via the existing
  // ReportingMonth/ReportingWeek composite uniqueness constraints.
  const monthRecord=await prisma.reportingMonth.findUnique({
    where:{churchId_year_month:{churchId:Number(churchId),year,month}},
    select:{id:true},
  })

  if(monthRecord){
    const numberedWeek=await prisma.reportingWeek.findFirst({
      where:{
        monthId:monthRecord.id,
        weekNumber,
        ...(excludeId ? {id:{not:excludeId}} : {}),
      },
      select:{id:true},
    })
    if(numberedWeek) return 'That reporting week already exists'
  }

  return null
}
function reportingMonthDto(month){
  const monthStart=new Date(Date.UTC(month.year,month.month-1,1))
  const monthEnd=new Date(Date.UTC(month.year,month.month-1,monthDays(month.year,month.month)))
  const covered=new Set()
  for(const week of month.weeks){
    const start=week.startDate<monthStart?monthStart:week.startDate
    const end=week.endDate>monthEnd?monthEnd:week.endDate
    for(let d=new Date(start);d<=end;d.setUTCDate(d.getUTCDate()+1)) covered.add(d.toISOString().slice(0,10))
  }
  const missingDates=[]
  for(let d=new Date(monthStart);d<=monthEnd;d.setUTCDate(d.getUTCDate()+1)){
    const key=d.toISOString().slice(0,10)
    if(!covered.has(key)) missingDates.push(key)
  }
  const totalDays=monthEnd.getUTCDate()
  return {
    ...month,
    weeks:month.weeks.map(w=>({
      id:w.id,
      weekNumber:w.weekNumber,
      startDate:w.startDate.toISOString().slice(0,10),
      endDate:w.endDate.toISOString().slice(0,10),
      status:w.status
    })),
    coverage:{
      totalDays,
      coveredDays:covered.size,
      missingDays:missingDates.length,
      complete:missingDates.length===0,
      missingDates
    }
  }
}

// Reporting calendar
app.get('/api/reporting/current', async (req,res,next)=>{
  try{
    const currentDate=currentChurchDate()
    const week=await findReportingWeekForDate(currentDate, Number(req.user.churchId))
    if(!week) return res.json({date:currentDate.toISOString().slice(0,10),month:null,week:null,day:currentDate.toLocaleDateString('en-NG',{weekday:'long',timeZone:'UTC'})})
    res.json({
      date:currentDate.toISOString().slice(0,10),
      day:currentDate.toLocaleDateString('en-NG',{weekday:'long',timeZone:'UTC'}),
      month:{id:week.month.id,year:week.month.year,month:week.month.month,status:week.month.status},
      week:{id:week.id,weekNumber:week.weekNumber,startDate:week.startDate.toISOString().slice(0,10),endDate:week.endDate.toISOString().slice(0,10),status:week.status},
    })
  }catch(e){next(e)}
})
app.get('/api/reporting/years', async (req,res,next)=>{
  try{
    const rows=await prisma.reportingMonth.findMany({
      where:{weeks:{some:{}}},
      select:{year:true},
      distinct:['year'],
      orderBy:{year:'desc'}
    })
    res.json(rows.map(row=>row.year))
  }catch(e){next(e)}
})
app.get('/api/reporting/months', async (req,res,next)=>{
  try{
    const year=Number(req.query.year||currentChurchDate().getUTCFullYear())
    const months=await prisma.reportingMonth.findMany({where:{year},include:{weeks:{orderBy:{weekNumber:'asc'}}},orderBy:{month:'asc'}})
    res.json(months.map(reportingMonthDto))
  }catch(e){next(e)}
})
app.get('/api/reporting/months/:id', async (req,res,next)=>{
  try{
    const id=Number(req.params.id)
    if(!Number.isInteger(id)||id<1)return res.status(400).json({message:'Invalid reporting month id'})
    const month=await prisma.reportingMonth.findUnique({where:{id},include:{weeks:{orderBy:{weekNumber:'asc'}}}})
    if(!month)return res.status(404).json({message:'Reporting month not found'})
    res.json(reportingMonthDto(month))
  }catch(e){next(e)}
})
app.put('/api/reporting/weeks/:id', requireAdmin, async (req,res,next)=>{
  try{
    const id=Number(req.params.id)
    if(!Number.isInteger(id)||id<1)return res.status(400).json({message:'Invalid reporting week id'})
    const existing=await prisma.reportingWeek.findUnique({where:{id}})
    if(!existing)return res.status(404).json({message:'Reporting week not found'})
    const end=normalizeDay(req.body.endDate)
    const period=reportingPeriodFromEndDate(end)
    const year=period?.year ?? Number(req.body.year)
    const month=period?.month ?? Number(req.body.month)
    const weekNumber=Number(req.body.weekNumber)
    const error=await validateReportingWeekRange({
      year,month,weekNumber,
      churchId: Number(req.user.churchId),
      startDate:req.body.startDate,
      endDate:req.body.endDate,
      excludeId:id
    })
    if(error)return res.status(400).json({message:error})
    const start=normalizeDay(req.body.startDate)
    const monthRecord=await prisma.reportingMonth.upsert({
      where:{churchId_year_month:{churchId:Number(req.user.churchId),year,month}},
      update:{},
      create:{year,month,createdById:currentUserId(req)}
    })
    const week=await prisma.reportingWeek.update({
      where:{id},
      data:{monthId:monthRecord.id,weekNumber,startDate:start,endDate:end}
    })
    if(existing.monthId!==monthRecord.id){
      const oldMonth=await prisma.reportingMonth.findUnique({where:{id:existing.monthId},include:{weeks:{orderBy:{weekNumber:'asc'}}}})
      if(oldMonth?.weeks.length===0) await prisma.reportingMonth.delete({where:{id:oldMonth.id}})
    }
    const full=await prisma.reportingMonth.findUnique({where:{id:monthRecord.id},include:{weeks:{orderBy:{weekNumber:'asc'}}}})
    res.json(reportingMonthDto(full))
  }catch(e){if(e?.code==='P2002')return res.status(409).json({message:'That reporting week already exists'});next(e)}
})

app.delete('/api/reporting/weeks/:id', requireAdmin, async (req,res,next)=>{
  try{
    const id=Number(req.params.id)
    if(!Number.isInteger(id)||id<1)return res.status(400).json({message:'Invalid reporting week id'})
    const week=await prisma.reportingWeek.findUnique({
      where:{id},
      include:{_count:{select:{activities:true,expenses:true,financialRecords:true,weeklyReports:true}}}
    })
    if(!week)return res.status(404).json({message:'Reporting week not found'})
    const linked=Object.values(week._count).reduce((sum,value)=>sum+value,0)
    if(linked>0)return res.status(409).json({message:'This week contains recorded data and cannot be deleted. Edit the date range instead.'})
    const monthId=week.monthId
    await prisma.reportingWeek.delete({where:{id}})
    const remaining=await prisma.reportingWeek.count({where:{monthId}})
    if(remaining===0)await prisma.reportingMonth.delete({where:{id:monthId}})
    res.json({message:'Calendar week deleted'})
  }catch(e){next(e)}
})

app.post('/api/reporting/weeks', requireAdmin, async (req,res,next)=>{
  try{
    const end=normalizeDay(req.body.endDate)
    const period=reportingPeriodFromEndDate(end)
    const year=period?.year ?? Number(req.body.year)
    const month=period?.month ?? Number(req.body.month)
    const weekNumber=Number(req.body.weekNumber)
    const error=await validateReportingWeekRange({year,month,weekNumber,churchId:Number(req.user.churchId),startDate:req.body.startDate,endDate:req.body.endDate})
    if(error)return res.status(400).json({message:error})
    const start=normalizeDay(req.body.startDate)
    const monthRecord=await prisma.reportingMonth.upsert({
      where:{churchId_year_month:{churchId:Number(req.user.churchId),year,month}},
      update:{},
      create:{year,month,createdById:currentUserId(req)}
    })
    const week=await prisma.reportingWeek.create({data:{monthId:monthRecord.id,weekNumber,startDate:start,endDate:end,createdById:currentUserId(req)}})
    const full=await prisma.reportingMonth.findUnique({where:{id:monthRecord.id},include:{weeks:{orderBy:{weekNumber:'asc'}}}})
    res.status(201).json(reportingMonthDto(full))
  }catch(e){if(e?.code==='P2002')return res.status(409).json({message:'That reporting week already exists'});next(e)}
})
function requireWeeklyReportCreate(req,res,next){if(req.user?.role!=='STAFF')return res.status(403).json({message:'Only staff accounts can create, edit or delete weekly reports'});next()}
function requireWeeklyReportView(req,res,next){next()}
const WEEKLY_SERVICES=['Pre-Sunday Prayer','Sunday School','Worship Service','Bible Study','House Fellowship','Prayer Meeting','Vigil','Revival Service','Intercessory Prayer','Anointing Service']
const WEEKLY_SPIRITUAL=['No. of Decision','No. of Water Baptism','No. of Healing','No. of Conversion','No. of Holy Spirit Baptism','No. of Deliverance']
const WEEKLY_INCOME_COUNT=24
const WEEKLY_EXPENDITURE_COUNT=24
function normalizeReportDate(value){
  const date=new Date(value)
  if(Number.isNaN(date.getTime())) return null
  date.setUTCHours(0,0,0,0)
  return date
}
function hasWeeklyReportContent({ numerical = [], spiritual = {}, income = [], expenditure = [] } = {}) {
  return (Array.isArray(numerical) && numerical.some(row => Number(row?.adult) > 0 || Number(row?.children) > 0 || Number(row?.visitor) > 0))
    || (spiritual && typeof spiritual === 'object' && Object.values(spiritual).some(value => Number(value) > 0))
    || (Array.isArray(income) && income.some(row => Number(row?.amount) > 0))
    || (Array.isArray(expenditure) && expenditure.some(row => Number(row?.amount) > 0))
}

function validateWeeklyPayload(body){
  const reportDate=normalizeReportDate(body?.reportDate)
  if(!reportDate)return{error:'A valid report date is required'}
  const numerical=Array.isArray(body?.numerical)?body.numerical:[]
  const income=Array.isArray(body?.income)?body.income:[]
  const expenditure=Array.isArray(body?.expenditure)?body.expenditure:[]
  const spiritual=body?.spiritual&&typeof body.spiritual==='object'?body.spiritual:{}
  if(numerical.length<WEEKLY_SERVICES.length)return{error:'The numerical section must contain at least 10 rows'}
  if(income.length<WEEKLY_INCOME_COUNT)return{error:'The income section must contain at least 24 rows'}
  if(expenditure.length<WEEKLY_EXPENDITURE_COUNT)return{error:'The expenditure section must contain at least 24 rows'}
  const integer=v=>{const n=Number(v);return Number.isInteger(n)&&n>=0?n:null}
  const amount=v=>{const n=Number(v);return Number.isFinite(n)&&n>=0&&Math.round(n*100)===n*100?n:null}
  const n=numerical.map((r,i)=>{
    const adult=integer(r?.adult),children=integer(r?.children),visitor=integer(r?.visitor)
    const service=String(r?.service||WEEKLY_SERVICES[i]||'').trim()
    if(adult===null||children===null||visitor===null||!service)return null
    return{sn:i+1,service,adult,children,visitor,total:adult+children+visitor}
  })
  if(n.some(row=>!row))return{error:'Attendance values must be whole numbers greater than or equal to 0'}
  const sp={}
  for(const label of WEEKLY_SPIRITUAL){const value=integer(spiritual[label]);if(value===null)return{error:'Spiritual experience values must be whole numbers greater than or equal to 0'};sp[label]=value}
  // Empty custom rows are valid and are ignored. A custom row with an amount
  // must have a name, while every named row must still contain a valid amount.
  const normalizeFinancialRows=(rows)=>{
    const normalized=[]
    for(const r of rows){
      const name=String(r?.name||'').trim()
      const rawAmount=r?.amount
      const value=amount(rawAmount)
      const hasAmount=rawAmount!==''&&rawAmount!==null&&rawAmount!==undefined
      if(!name&&(!hasAmount||value===0)) continue
      if(!name||value===null)return null
      normalized.push({sn:normalized.length+1,name,amount:value})
    }
    return normalized
  }
  const inc=normalizeFinancialRows(income)
  const exp=normalizeFinancialRows(expenditure)
  if(!inc||!exp)return{error:'Financial amounts must be valid non-negative numbers with at most 2 decimal places and every non-zero custom row must have a name'}
  if (!hasWeeklyReportContent({ numerical: n, spiritual: sp, income: inc, expenditure: exp })) {
    return { error: 'This report is empty. Enter at least one attendance, spiritual-experience or financial value before saving.' }
  }
  const totalIncome=inc.reduce((sum,row)=>sum+row.amount,0)
  const totalExpenditure=exp.reduce((sum,row)=>sum+row.amount,0)
  return{data:{reportDate,numerical:n,spiritual:sp,income:inc,expenditure:exp,totalIncome,totalExpenditure,balance:totalIncome-totalExpenditure}}
}
const reportDto=r=>({...r,reportDate:r.reportDate.toISOString().slice(0,10),totalIncome:Number(r.totalIncome),totalExpenditure:Number(r.totalExpenditure),balance:Number(r.balance)})
app.get('/api/weekly-reports',requireWeeklyReportView,async(req,res,next)=>{
 try{
  const where={},search=String(req.query.search||'').trim(),month=String(req.query.month||''),year=String(req.query.year||'')
  if(/^\d{4}-\d{2}$/.test(month)){const[y,m]=month.split('-').map(Number);where.reportDate={gte:new Date(Date.UTC(y,m-1,1)),lt:new Date(Date.UTC(y,m,1))}}
  else if(/^\d{4}$/.test(year)){const y=Number(year);where.reportDate={gte:new Date(Date.UTC(y,0,1)),lt:new Date(Date.UTC(y+1,0,1))}}
  else if(search){const d=normalizeReportDate(search);if(d){const end=new Date(d);end.setUTCDate(end.getUTCDate()+1);where.reportDate={gte:d,lt:end}}}
  const rows=await prisma.weeklyReport.findMany({where,orderBy:{reportDate:'desc'},include:{createdBy:{select:{id:true,name:true,email:true,role:true}}}})
  res.json(rows.filter(hasWeeklyReportContent).map(reportDto))
 }catch(e){next(e)}
})
app.get('/api/weekly-reports/:id',requireWeeklyReportView,async(req,res,next)=>{
 try{const id=Number(req.params.id);if(!Number.isInteger(id)||id<1)return res.status(400).json({message:'Invalid report id'});const r=await prisma.weeklyReport.findUnique({where:{id},include:{createdBy:{select:{id:true,name:true,email:true,role:true}}}});if(!r)return res.status(404).json({message:'Weekly report not found'});res.json(reportDto(r))}catch(e){next(e)}
})
function sameWeeklyReport(a,b){
 return a.reportDate.getTime()===b.reportDate.getTime()
  && JSON.stringify(a.numerical)===JSON.stringify(b.numerical)
  && JSON.stringify(a.spiritual)===JSON.stringify(b.spiritual)
  && JSON.stringify(a.income)===JSON.stringify(b.income)
  && JSON.stringify(a.expenditure)===JSON.stringify(b.expenditure)
  && Number(a.totalIncome)===Number(b.totalIncome)
  && Number(a.totalExpenditure)===Number(b.totalExpenditure)
  && Number(a.balance)===Number(b.balance)
}

app.post('/api/weekly-reports',requireWeeklyReportCreate,async(req,res,next)=>{
 try{
  const v=validateWeeklyPayload(req.body);if(v.error)return res.status(400).json({message:v.error})
  const d=v.data
  const clientRequestId=String(req.get('X-Client-Request-Id')||'').trim().slice(0,120)||null

  if(clientRequestId){
   const previous=await prisma.weeklyReport.findUnique({where:{churchId_clientRequestId:{churchId:Number(req.user.churchId),clientRequestId}},include:{createdBy:{select:{id:true,name:true,email:true,role:true}}}})
   if(previous)return res.status(200).json({...reportDto(previous),duplicate:true,idempotent:true})
  }

  const reportingWeek=await findReportingWeekForDate(d.reportDate, Number(req.user.churchId))
  if(!reportingWeek)return res.status(400).json({message:'This date is not included in a configured reporting week. Ask an administrator to update Calendar settings.'})
  const r=await prisma.weeklyReport.create({
   data:{...d,reportingWeekId:reportingWeek?.id||null,createdById:currentUserId(req),clientRequestId},
   include:{createdBy:{select:{id:true,name:true,email:true,role:true}}},
  })
  res.status(201).json(reportDto(r))
 }catch(e){
  if(e?.code==='P2002'){
   const existing=await prisma.weeklyReport.findFirst({where:{reportDate:validateWeeklyPayload(req.body).data.reportDate},include:{createdBy:{select:{id:true,name:true,email:true,role:true}}}}).catch(()=>null)
   if(existing){
    const submitted=validateWeeklyPayload(req.body).data
    if(sameWeeklyReport(existing,submitted))return res.status(200).json({...reportDto(existing),duplicate:true})
    return res.status(409).json({message:'A weekly report already exists for that date with different data.',conflict:true,existing:reportDto(existing)})
   }
   return res.status(409).json({message:'This offline submission was already processed.',duplicate:true})
  }
  next(e)
 }
})
app.put('/api/weekly-reports/:id',requireWeeklyReportCreate,async(req,res,next)=>{
 try{
  const id=Number(req.params.id);if(!Number.isInteger(id)||id<1)return res.status(400).json({message:'Invalid report id'})
  const v=validateWeeklyPayload(req.body);if(v.error)return res.status(400).json({message:v.error})
  const reportingWeek=await findReportingWeekForDate(v.data.reportDate, Number(req.user.churchId))
  if(!reportingWeek)return res.status(400).json({message:'This date is not included in a configured reporting week. Ask an administrator to update Calendar settings.'})
  const r=await prisma.weeklyReport.update({where:{id},data:{...v.data,reportingWeekId:reportingWeek?.id||null},include:{createdBy:{select:{id:true,name:true,email:true,role:true}}}})
  res.json(reportDto(r))
 }catch(e){if(e?.code==='P2025')return res.status(404).json({message:'Weekly report not found'});if(e?.code==='P2002')return res.status(409).json({message:'A weekly report already exists for that date'});next(e)}
})
app.delete('/api/weekly-reports/:id',requireWeeklyReportCreate,async(req,res,next)=>{
 try{const id=Number(req.params.id);if(!Number.isInteger(id)||id<1)return res.status(400).json({message:'Invalid report id'});await prisma.weeklyReport.delete({where:{id}});res.json({message:'Weekly report deleted'})}catch(e){if(e?.code==='P2025')return res.status(404).json({message:'Weekly report not found'});next(e)}
})

app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`
    res.json({ status: 'ok', database: 'connected', service: 'living-bells-backend' })
  } catch {
    res.status(503).json({ status: 'error', database: 'disconnected', service: 'living-bells-backend' })
  }
})

app.get('/api/dashboard', async (req, res, next) => {
  try {
    const staffOnly = req.user.role === 'STAFF'
    const userId = currentUserId(req)
    const [attendance, expenses, activities, finances] = await Promise.all([
      prisma.attendance.findMany({
        where: staffOnly ? { recordedById: userId } : undefined,
        include: { activity: true, recordedBy: { select: { id: true, name: true, email: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.expense.findMany({
        where: staffOnly ? { recordedById: userId } : undefined,
        include: { activity: true, recordedBy: { select: { id: true, name: true, email: true } } },
        orderBy: { date: 'desc' },
      }),
      prisma.activity.findMany({
        where: staffOnly ? { recordedById: userId } : undefined,
        include: { recordedBy: { select: { id: true, name: true, email: true } } },
        orderBy: { date: 'desc' },
      }),
      prisma.financialRecord.findMany({
        where: staffOnly ? { recordedById: userId } : undefined,
        include: { recordedBy: { select: { id: true, name: true, email: true } } },
        orderBy: { recordDate: 'desc' },
      }),
    ])
    res.json({ attendance, expenses, activities, finances })
  } catch (error) { next(error) }
})

app.get('/api/activities', async (req, res, next) => {
  try {
    res.json(await prisma.activity.findMany({
      where: req.user.role === 'STAFF' ? { recordedById: currentUserId(req) } : undefined,
      include: { recordedBy: { select: { id: true, name: true, email: true } } },
      orderBy: { date: 'desc' },
    }))
  } catch (error) { next(error) }
})

app.post('/api/activities', requireStaff, async (req, res, next) => {
  try {
    const { name, type, date } = req.body
    const activityDate = new Date(date)
    const reportingWeek = await findReportingWeekForDate(activityDate, Number(req.user.churchId))
    if (!name?.trim() || Number.isNaN(activityDate.getTime())) return res.status(400).json({ message: 'Valid name and date are required' })
    if (!reportingWeek) return res.status(400).json({ message: 'This date is not included in a configured reporting week. Ask an administrator to update Calendar settings.' })
    const activity = await prisma.activity.create({ data: { name: name.trim(), type: type?.trim() || null, date: activityDate, reportingWeekId: reportingWeek.id, recordedById: currentUserId(req) }, include: { recordedBy: { select: { id: true, name: true, email: true } } } })
    res.status(201).json(activity)
  } catch (error) { next(error) }
})

app.put('/api/activities/:id', requireStaff, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    const { name, type, date } = req.body
    const activityDate = new Date(date)
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid activity id' })
    if (!name?.trim() || Number.isNaN(activityDate.getTime())) return res.status(400).json({ message: 'Valid name and date are required' })

    const existing = await prisma.activity.findUnique({ where: { id } })
    if (!existing) return res.status(404).json({ message: 'Activity not found' })
    if (existing.recordedById !== currentUserId(req)) return res.status(403).json({ message: 'You can only edit your own activities' })
    const reportingWeek = await findReportingWeekForDate(activityDate, Number(req.user.churchId))
    if (!reportingWeek) return res.status(400).json({ message: 'This date is not included in a configured reporting week. Ask an administrator to update Calendar settings.' })

    const activity = await prisma.activity.update({
      where: { id },
      data: { name: name.trim(), type: type?.trim() || null, date: activityDate, reportingWeekId: reportingWeek.id },
      include: { recordedBy: { select: { id: true, name: true, email: true } } },
    })
    res.json(activity)
  } catch (error) { next(error) }
})

app.delete('/api/activities/:id', requireStaff, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid activity id' })
    const activity = await prisma.activity.findUnique({ where: { id }, select: { id: true, recordedById: true } })
    if (!activity) return res.status(404).json({ message: 'Activity not found' })
    if (activity.recordedById !== currentUserId(req) && req.user?.role !== 'ADMIN') return res.status(403).json({ message: 'You can only delete your own activities' })
    await prisma.activity.delete({ where: { id } })
    res.json({ message: 'Activity deleted', id })
  } catch (error) { next(error) }
})

app.get('/api/attendance', async (req, res, next) => {
  try {
    res.json(await prisma.attendance.findMany({
      where: req.user.role === 'STAFF' ? { recordedById: currentUserId(req) } : undefined,
      include: { activity: true, recordedBy: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
    }))
  } catch (error) { next(error) }
})

app.post('/api/attendance', requireStaff, async (req, res, next) => {
  try {
    const { activityId, service, date, groups = {} } = req.body
    const id = Number(activityId)
    let activity

    if (Number.isInteger(id) && id > 0) {
      activity = await prisma.activity.findUnique({ where: { id } })
      if (!activity) return res.status(404).json({ message: 'Activity not found' })
      if (activity.recordedById !== currentUserId(req)) return res.status(403).json({ message: 'You can only record attendance for your own activities' })
      if (!await findReportingWeekForDate(activity.date, Number(req.user.churchId))) return res.status(400).json({ message: 'This date is not included in a configured reporting week. Ask an administrator to update Calendar settings.' })
    } else {
      const activityDate = new Date(date)
      if (!service?.trim() || Number.isNaN(activityDate.getTime())) return res.status(400).json({ message: 'Valid service and date are required' })
      const reportingWeek = await findReportingWeekForDate(activityDate, Number(req.user.churchId))
      if (!reportingWeek) return res.status(400).json({ message: 'This date is not included in a configured reporting week. Ask an administrator to update Calendar settings.' })
      activity = await prisma.activity.create({ data: { name: service.trim(), type: 'service', date: activityDate, reportingWeekId: reportingWeek.id, recordedById: currentUserId(req) } })
    }

    const value = (group, gender) => Math.max(0, Number(groups?.[group]?.[gender] || 0))

    const attendance = await prisma.attendance.upsert({
      where: { activityId: activity.id },
      update: {
        childrenMale: value('Children', 'male'),
        childrenFemale: value('Children', 'female'),
        teenagersMale: value('Teenagers', 'male'),
        teenagersFemale: value('Teenagers', 'female'),
        youthMale: value('Youth', 'male'),
        youthFemale: value('Youth', 'female'),
        adultsMale: value('Adults', 'male'),
        adultsFemale: value('Adults', 'female'),
        recordedById: currentUserId(req),
      },
      create: {
        activityId: activity.id,
        recordedById: Number(req.user.sub),
        childrenMale: value('Children', 'male'),
        childrenFemale: value('Children', 'female'),
        teenagersMale: value('Teenagers', 'male'),
        teenagersFemale: value('Teenagers', 'female'),
        youthMale: value('Youth', 'male'),
        youthFemale: value('Youth', 'female'),
        adultsMale: value('Adults', 'male'),
        adultsFemale: value('Adults', 'female'),
      },
      include: { activity: true, recordedBy: { select: { id: true, name: true, email: true } } },
    })

    res.status(201).json(attendance)
  } catch (error) { next(error) }
})

app.delete('/api/attendance/:id', requireStaff, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid attendance id' })
    const attendance = await prisma.attendance.findUnique({ where: { id }, select: { id: true, recordedById: true } })
    if (!attendance) return res.status(404).json({ message: 'Attendance record not found' })
    if (attendance.recordedById !== currentUserId(req) && req.user?.role !== 'ADMIN') return res.status(403).json({ message: 'You can only delete your own attendance records' })
    await prisma.attendance.delete({ where: { id } })
    res.json({ message: 'Attendance record deleted', id })
  } catch (error) { next(error) }
})

app.get('/api/expenses', async (req, res, next) => {
  try {
    res.json(await prisma.expense.findMany({
      where: req.user.role === 'STAFF' ? { recordedById: currentUserId(req) } : undefined,
      include: { activity: true, recordedBy: { select: { id: true, name: true, email: true } } },
      orderBy: { date: 'desc' },
    }))
  } catch (error) { next(error) }
})

app.post('/api/expenses', requireStaff, async (req, res, next) => {
  try {
    const { activityId, description, title, category = 'General', amount, date } = req.body
    const expenseDate = new Date(date)
    const reportingWeek = await findReportingWeekForDate(expenseDate, Number(req.user.churchId))
    const numericAmount = Number(amount)
    if (!(description || title)?.trim() || !Number.isFinite(numericAmount) || numericAmount < 0 || Number.isNaN(expenseDate.getTime())) {
      return res.status(400).json({ message: 'Valid description, non-negative amount and date are required' })
    }
    if (!reportingWeek) return res.status(400).json({ message: 'This date is not included in a configured reporting week. Ask an administrator to update Calendar settings.' })
    const linkedActivityId = activityId ? Number(activityId) : null
    if (linkedActivityId !== null) {
      if (!Number.isInteger(linkedActivityId) || linkedActivityId <= 0) return res.status(400).json({ message: 'Invalid activity id' })
      const activity = await prisma.activity.findUnique({ where: { id: linkedActivityId }, select: { id: true, recordedById: true } })
      if (!activity) return res.status(404).json({ message: 'Activity not found' })
      if (activity.recordedById !== currentUserId(req)) return res.status(403).json({ message: 'You can only attach expenses to your own activities' })
    }
    const expense = await prisma.expense.create({
      data: {
        activityId: linkedActivityId,
        description: (description || title).trim(),
        category: String(category || 'General').trim() || 'General',
        amount: numericAmount,
        reportingWeekId: reportingWeek?.id || null,
        recordedById: currentUserId(req),
        date: expenseDate,
      },
      include: { activity: true, recordedBy: { select: { id: true, name: true, email: true } } },
    })
    res.status(201).json(expense)
  } catch (error) { next(error) }
})


app.get('/api/finances', async (req, res, next) => {
  try {
    const records = await prisma.financialRecord.findMany({
      where: ownRecordFilter(req),
      include: { recordedBy: { select: { id: true, name: true, email: true } } },
      orderBy: { recordDate: 'desc' },
    })
    res.json(records)
  } catch (error) { next(error) }
})

app.post('/api/finances', requireStaff, async (req, res, next) => {
  try {
    const { type, category, amount, description, recordDate } = req.body
    const normalizedType = String(type || '').toUpperCase()
    const normalizedCategory = String(category || '').trim()
    const value = Number(amount)
    const date = new Date(recordDate)
    const reportingWeek = await findReportingWeekForDate(date, Number(req.user.churchId))
    if (!['INCOME', 'EXPENSE'].includes(normalizedType)) return res.status(400).json({ message: 'Type must be INCOME or EXPENSE' })
    if (!normalizedCategory) return res.status(400).json({ message: 'Category is required' })
    if (!Number.isFinite(value) || value <= 0) return res.status(400).json({ message: 'Amount must be greater than zero' })
    if (Number.isNaN(date.getTime())) return res.status(400).json({ message: 'A valid transaction date is required' })
    if (!reportingWeek) return res.status(400).json({ message: 'This date is not included in a configured reporting week. Ask an administrator to update Calendar settings.' })
    const record = await prisma.financialRecord.create({
      data: { type: normalizedType, category: normalizedCategory, amount: value, description: String(description || '').trim() || null, recordDate: date, reportingWeekId: reportingWeek.id, recordedById: Number(req.user.sub) },
      include: { recordedBy: { select: { id: true, name: true, email: true } } },
    })
    res.status(201).json(record)
  } catch (error) { next(error) }
})

app.delete('/api/finances/:id', requireStaff, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid finance record id' })
    const record = await prisma.financialRecord.findUnique({ where: { id }, select: { id: true, recordedById: true } })
    if (!record) return res.status(404).json({ message: 'Finance record not found' })
    if (record.recordedById !== currentUserId(req) && req.user?.role !== 'ADMIN') return res.status(403).json({ message: 'You can only delete your own finance records' })
    await prisma.financialRecord.delete({ where: { id } })
    res.json({ message: 'Finance record deleted', id })
  } catch (error) { next(error) }
})

app.post('/api/admin/staff/invitations', requireAdmin, async (req, res, next) => {
  try {
    const code = crypto.randomBytes(8).toString('hex').toUpperCase()
    const codeHash = crypto.createHash('sha256').update(code).digest('hex')
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000)

    const invitation = await prisma.staffInvitation.create({
      data: {
        name: null,
        email: null,
        department: null,
        position: null,
        codeHash,
        invitedById: currentUserId(req),
        churchId: req.user.churchId,
        expiresAt,
      },
    })

    res.status(201).json({
      message: 'Staff invitation created successfully. It expires in exactly 10 minutes.',
      invitation: { id: invitation.id, code, expiresAt, usedAt: null, status: 'Unused' },
    })
  } catch (error) { next(error) }
})

app.get('/api/admin/staff/invitations', requireAdmin, async (req, res, next) => {
  try {
    const invitations = await prisma.staffInvitation.findMany({
      where: req.user.role === 'DEV' ? {} : { churchId: req.user.churchId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, expiresAt: true, usedAt: true, createdAt: true },
    })
    res.json(invitations.map(item => ({
      ...item,
      status: item.usedAt ? 'Used' : item.expiresAt <= new Date() ? 'Expired' : 'Unused',
    })))
  } catch (error) { next(error) }
})

app.get('/api/admin/staff/count', requireAdmin, async (req, res, next) => {
  try {
    const [active, pending] = await Promise.all([
      prisma.user.count({ where: { role: 'STAFF', isActive: true, deletedAt: null, ...(req.user.role === 'DEV' ? {} : { churchId: req.user.churchId }) } }),
      prisma.staffInvitation.count({ where: { usedAt: null, expiresAt: { gt: new Date() } } }),
    ])
    res.json({ active, pending, total: active + pending })
  } catch (error) { next(error) }
})

app.get('/api/admin/staff', requireAdmin, async (req, res, next) => {
  try {
    const staff = await prisma.user.findMany({
      where: { role: 'STAFF', deletedAt: null, ...(req.user.role === 'DEV' ? {} : { churchId: req.user.churchId }) },
      orderBy: { name: 'asc' },
      select: {
        id: true, name: true, email: true, role: true, department: true, position: true, isActive: true, emailVerifiedAt: true, createdAt: true,
        _count: { select: { recordedActivities: true, recordedAttendances: true, recordedExpenses: true, financialRecords: true, weeklyReportsCreated: true, staffReviews: true } },
      },
    })
    res.json(staff.map(item => ({
      ...item,
      emailVerified: Boolean(item.emailVerifiedAt),
      recordCount: item._count.recordedActivities + item._count.recordedAttendances + item._count.recordedExpenses + item._count.financialRecords + item._count.weeklyReportsCreated,
      reviewCount: item._count.staffReviews,
      _count: undefined,
    })))
  } catch (error) { next(error) }
})

app.patch('/api/admin/staff/:staffId/status', requireAdmin, async (req, res, next) => {
  try {
    const staffId = Number(req.params.staffId)
    if (!Number.isInteger(staffId)) return res.status(400).json({ message: 'Invalid staff id' })
    const isActive = Boolean(req.body?.isActive)
    const staff = await prisma.user.findFirst({ where: { id: staffId, role: 'STAFF', deletedAt: null, ...(req.user.role === 'DEV' ? {} : { churchId: req.user.churchId }) }, select: { id: true, isActive: true } })
    if (!staff) return res.status(404).json({ message: 'Staff member not found' })
    const updated = await prisma.user.update({ where: { id: staffId }, data: { isActive }, select: { id: true, isActive: true } })
    res.json(updated)
  } catch (error) { next(error) }
})

app.delete('/api/admin/staff/:staffId', requireAdmin, async (req, res, next) => {
  try {
    const staffId = Number(req.params.staffId)
    if (!Number.isInteger(staffId)) return res.status(400).json({ message: 'Invalid staff id' })
    const staff = await prisma.user.findFirst({
      where: { id: staffId, role: 'STAFF', deletedAt: null, ...(req.user.role === 'DEV' ? {} : { churchId: req.user.churchId }) },
      select: { id: true },
    })
    if (!staff) return res.status(404).json({ message: 'Staff member not found' })
    const deletedAt = new Date()
    const passwordHash = await bcrypt.hash(crypto.randomBytes(48).toString('hex'), 12)
    await prisma.$transaction(async tx => {
      await retireUserAccount(tx, { id: staffId, role: 'STAFF', passwordHash, deletedAt })
    })
    res.json({ message: 'Staff account deleted and deactivated. Historical records are preserved.', id: staffId })
  } catch (error) {
    if (error?.code === 'ACCOUNT_NOT_FOUND') return res.status(404).json({ message: 'Staff member was already deleted or is no longer available.' })
    next(error)
  }
})

app.get('/api/admin/staff/:staffId/reviews', requireAdmin, async (req, res, next) => {
  try {
    const staffId = Number(req.params.staffId)
    if (!Number.isInteger(staffId)) return res.status(400).json({ message: 'Invalid staff id' })
    const staff = await prisma.user.findFirst({ where: { id: staffId, role: 'STAFF', deletedAt: null, ...(req.user.role === 'DEV' ? {} : { churchId: req.user.churchId }) }, select: { id: true } })
    if (!staff) return res.status(404).json({ message: 'Staff member not found' })
    const reviews = await prisma.sundayReview.findMany({
      where: { staffId },
      include: { admin: { select: { id: true, name: true, email: true } } },
      orderBy: { reviewDate: 'desc' },
    })
    res.json(reviews)
  } catch (error) { next(error) }
})

app.post('/api/admin/staff/:staffId/reviews', requireAdmin, async (req, res, next) => {
  try {
    const staffId = Number(req.params.staffId)
    const reviewDate = new Date(req.body.reviewDate)
    const rating = String(req.body.rating || '').toUpperCase()
    const comment = String(req.body.comment || '').trim() || null
    if (!Number.isInteger(staffId) || Number.isNaN(reviewDate.getTime())) return res.status(400).json({ message: 'Valid staff and Sunday review date are required' })
    if (reviewDate.getDay() !== 0) return res.status(400).json({ message: 'Sunday reviews must use a Sunday date' })
    if (!['EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'BAD'].includes(rating)) return res.status(400).json({ message: 'Rating must be Excellent, Good, Fair, Poor or Bad' })

    const staff = await prisma.user.findFirst({ where: { id: staffId, role: 'STAFF' } })
    if (!staff) return res.status(404).json({ message: 'Staff member not found' })

    const review = await prisma.sundayReview.upsert({
      where: { staffId_reviewDate: { staffId, reviewDate } },
      update: { rating, comment, adminId: Number(req.user.sub) },
      create: { staffId, adminId: Number(req.user.sub), reviewDate, rating, comment },
      include: { staff: { select: { id: true, name: true, email: true } }, admin: { select: { id: true, name: true, email: true } } },
    })
    res.status(201).json(review)
  } catch (error) { next(error) }
})


app.get('/api/dev/settings/church-registration', requireDevReady, async (_req, res, next) => {
  try {
    const setting = await prisma.platformSetting.findUnique({ where: { key: 'CHURCH_REGISTRATION_AUTO_APPROVE' }, select: { value: true, updatedAt: true, updatedById: true } })
    res.set('Cache-Control', 'no-store')
    res.json({ autoApprove: setting?.value === true, updatedAt: setting?.updatedAt || null, updatedById: setting?.updatedById || null })
  } catch (error) { next(error) }
})

app.patch('/api/dev/settings/church-registration', requireDevReady, async (req, res, next) => {
  try {
    if (typeof req.body?.autoApprove !== 'boolean') return res.status(400).json({ message: 'Choose whether new church applications should require manual approval or be automatically approved.' })
    const autoApprove = req.body.autoApprove
    if (autoApprove && IS_PRODUCTION && (!RESEND_API_KEY || !RESEND_FROM_EMAIL)) {
      return res.status(503).json({ message: 'Configure RESEND_API_KEY and RESEND_FROM_EMAIL on the backend before enabling automatic approval. Approved applicants must receive a secure activation link.' })
    }
    const setting = await prisma.platformSetting.upsert({
      where: { key: 'CHURCH_REGISTRATION_AUTO_APPROVE' },
      create: { key: 'CHURCH_REGISTRATION_AUTO_APPROVE', value: autoApprove, updatedById: currentUserId(req) },
      update: { value: autoApprove, updatedById: currentUserId(req) },
      select: { key: true, value: true, updatedAt: true, updatedById: true },
    })
    res.set('Cache-Control', 'no-store')
    res.json({ autoApprove: setting.value === true, updatedAt: setting.updatedAt, updatedById: setting.updatedById, message: autoApprove ? 'Automatic church approval enabled. New valid applications will be approved automatically after submission.' : 'Manual church approval enabled. New applications will wait for a developer decision.' })
  } catch (error) { next(error) }
})

app.get('/api/dev/church-applications', requireDevReady, async (_req, res, next) => {
  try {
    const applications = await prisma.churchApplication.findMany({
      orderBy: { createdAt: 'desc' },
      include: { church: { select: { id: true, name: true } }, reviewedBy: { select: { id: true, name: true, email: true } } },
    })
    res.set('Cache-Control', 'no-store')
    res.json(applications)
  } catch (error) { next(error) }
})

app.patch('/api/dev/church-applications/:id', requireDevReady, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    const action = String(req.body?.action || '').toUpperCase()
    const note = String(req.body?.note || '').trim() || null
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid application id.' })
    if (!['APPROVE', 'REJECT', 'NEEDS_INFO'].includes(action)) return res.status(400).json({ message: 'Action must be APPROVE, REJECT or NEEDS_INFO.' })
    const application = await prisma.churchApplication.findUnique({ where: { id } })
    if (!application) return res.status(404).json({ message: 'Application not found.' })
    if (application.status !== 'PENDING' && application.status !== 'NEEDS_INFO') return res.status(409).json({ message: 'This application has already been decided.' })
    if (action === 'NEEDS_INFO' && !note) return res.status(400).json({ message: 'Add a note describing the information required.' })
    if (action === 'REJECT' && !note) return res.status(400).json({ message: 'A rejection reason is required.' })
    if (action === 'APPROVE' && IS_PRODUCTION && (!RESEND_API_KEY || !RESEND_FROM_EMAIL)) return res.status(503).json({ message: 'Email delivery must be configured before approving applications. Set RESEND_API_KEY and RESEND_FROM_EMAIL on the backend.' })

    let activationLink = null
    let activationEmailSent = false
    let updated
    if (action === 'APPROVE') {
      const rawToken = crypto.randomBytes(32).toString('base64url')
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
      const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000)
      const result = await prisma.$transaction(async tx => {
        const church = await tx.church.create({
          data: { name: application.churchName, denomination: application.denomination, address: application.address, contactEmail: application.applicantEmail, phone: application.phone },
        })
        const claimed = await tx.churchApplication.updateMany({
          where: { id, status: { in: ['PENDING', 'NEEDS_INFO'] } },
          data: { status: 'APPROVED', reviewNote: note, reviewedById: currentUserId(req), reviewedAt: new Date(), churchId: church.id, activationTokenHash: tokenHash, activationExpiresAt: expiresAt },
        })
        if (claimed.count !== 1) {
          const conflict = new Error('This application has already been reviewed.')
          conflict.code = 'APPLICATION_ALREADY_REVIEWED'
          throw conflict
        }
        const next = await tx.churchApplication.findUnique({ where: { id } })
        const applicant = await tx.user.findMany({ where: { role: 'DEV', isActive: true }, select: { id: true } })
        if (applicant.length) await tx.notification.createMany({ data: applicant.map(user => ({ userId: user.id, type: 'CHURCH_APPLICATION', title: 'Church application approved', message: `${application.churchName} was approved and is awaiting administrator activation.`, metadata: { applicationId: id } })) })
        return next
      })
      updated = result
      const generatedLink = `${APP_BASE_URL}/#churchActivation=${encodeURIComponent(rawToken)}`
      try {
        activationEmailSent = await sendPlatformEmail({
          to: application.applicantEmail,
          subject: `Activate ${application.churchName} on Living Bells`,
          text: `Your church application was approved. Open this one-time link within 72 hours to verify this email address and set the church administrator password: ${generatedLink}`,
          html: `<p>Your church application was approved.</p><p><a href="${generatedLink}">Activate your church administrator account</a></p><p>This one-time link expires in 72 hours. Use it to verify this email address and set your password.</p>`,
        })
        if (!activationEmailSent && process.env.NODE_ENV !== 'production') activationLink = generatedLink
        else if (!activationEmailSent) activationLink = null
      } catch {
        activationEmailSent = false
        activationLink = IS_PRODUCTION ? null : generatedLink
      }
    } else {
      updated = await prisma.churchApplication.update({
        where: { id },
        data: { status: action === 'REJECT' ? 'REJECTED' : 'NEEDS_INFO', reviewNote: note, reviewedById: currentUserId(req), reviewedAt: new Date(), activationTokenHash: null, activationExpiresAt: null },
      })
    }
    if (action !== 'APPROVE') {
      await sendPlatformEmail({
        to: application.applicantEmail,
        subject: action === 'REJECT' ? 'Update on your Living Bells church application' : 'More information needed for your Living Bells application',
        text: action === 'REJECT' ? `Your application for ${application.churchName} was not approved. Review note: ${note}` : `We need more information about your application for ${application.churchName}. Please reply to this email with: ${note}`,
        html: action === 'REJECT'
          ? `<p>Your application for <strong>${escapeEmailHtml(application.churchName)}</strong> was not approved.</p><p>Review note: ${escapeEmailHtml(note)}</p>`
          : `<p>We need more information about your application for <strong>${escapeEmailHtml(application.churchName)}</strong>.</p><p>Please reply to this email with: ${escapeEmailHtml(note)}</p>`,
      }).catch(() => false)
    }
    const emailDeliveryFailed = action === 'APPROVE' && IS_PRODUCTION && !activationEmailSent
    res.json({
      application: updated,
      activationLink,
      activationExpiresAt: updated.activationExpiresAt,
      emailDeliveryFailed,
      message: action === 'APPROVE'
        ? emailDeliveryFailed ? 'Application approved, but the activation email was not delivered. Retry sending it from this queue.' : activationLink ? 'Application approved. Share the one-time activation link securely with the applicant; it expires in 72 hours.' : 'Application approved and the activation email was sent.'
        : action === 'REJECT' ? 'Application rejected.' : 'More information requested.',
    })
  } catch (error) {
    if (error?.code === 'APPLICATION_ALREADY_REVIEWED') return res.status(409).json({ message: error.message })
    next(error)
  }
})

app.post('/api/dev/church-applications/:id/resend-activation', requireDevReady, async (req, res, next) => {
  try {
    if (!RESEND_API_KEY || !RESEND_FROM_EMAIL) return res.status(503).json({ message: 'Configure RESEND_API_KEY and RESEND_FROM_EMAIL on the backend before sending activation emails.' })
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid application id.' })
    const application = await prisma.churchApplication.findFirst({ where: { id, status: 'APPROVED', activatedAt: null, churchId: { not: null } } })
    if (!application) return res.status(404).json({ message: 'An approved, unactivated application was not found.' })
    const rawToken = crypto.randomBytes(32).toString('base64url')
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
    const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000)
    const updated = await prisma.churchApplication.updateMany({
      where: { id, status: 'APPROVED', activatedAt: null, activationTokenHash: application.activationTokenHash },
      data: { activationTokenHash: tokenHash, activationExpiresAt: expiresAt },
    })
    if (updated.count !== 1) return res.status(409).json({ message: 'The application changed while the activation email was being prepared.' })
    const link = `${APP_BASE_URL}/#churchActivation=${encodeURIComponent(rawToken)}`
    try {
      await sendPlatformEmail({
        to: application.applicantEmail,
        subject: `Activate ${application.churchName} on Living Bells`,
        text: `Your church application was approved. Use this one-time link within 72 hours to verify this email address and set the administrator password: ${link}`,
        html: `<p>Your church application was approved.</p><p><a href="${link}">Activate your church administrator account</a></p><p>This one-time link expires in 72 hours.</p>`,
      })
    } catch {
      return res.status(502).json({ message: 'The activation email could not be delivered. You can retry sending it.' })
    }
    res.json({ message: 'A new one-time activation email was sent. Any earlier activation link has been replaced.', activationExpiresAt: expiresAt })
  } catch (error) { next(error) }
})

function requireChurchAdmin(req, res, next) {
  if (req.user?.role !== 'ADMIN') return res.status(403).json({ message: 'Church administrator access is required.' })
  if (!req.user?.churchId) return res.status(403).json({ message: 'This administrator is not assigned to a church.' })
  next()
}

app.get('/api/support/tickets', async (req, res, next) => {
  try {
    if (req.user.role !== 'DEV' && req.user.role !== 'ADMIN') return res.status(403).json({ message: 'Church administrator access is required.' })
    const where = req.user.role === 'DEV' ? {} : { churchId: req.user.churchId }
    const tickets = await prisma.supportTicket.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      include: { church: { select: { id: true, name: true } }, createdBy: { select: { id: true, name: true, email: true } }, _count: { select: { messages: true } } },
    })
    res.json(tickets)
  } catch (error) { next(error) }
})

app.post('/api/support/tickets', requireChurchAdmin, async (req, res, next) => {
  try {
    const title = String(req.body?.title || '').trim()
    const category = String(req.body?.category || 'BUG').trim().toUpperCase()
    const description = String(req.body?.description || '').trim()
    if (title.length < 4 || description.length < 10 || !['BUG', 'QUESTION', 'ACCESS', 'DATA', 'OTHER'].includes(category)) return res.status(400).json({ message: 'Provide a title, a detailed description and a valid category.' })
    const ticket = await prisma.supportTicket.create({
      data: { churchId: req.user.churchId, createdById: currentUserId(req), title, category, description },
      include: { church: { select: { id: true, name: true } }, createdBy: { select: { id: true, name: true, email: true } } },
    })
    const developers = await prisma.user.findMany({ where: { role: 'DEV', isActive: true }, select: { id: true, email: true } })
    if (developers.length) await prisma.notification.createMany({ data: developers.map(user => ({ userId: user.id, type: 'SUPPORT_TICKET', title: 'New support ticket', message: (ticket.church?.name || 'A church') + ': ' + title, metadata: { ticketId: ticket.id } })) })
    await Promise.allSettled(developers.map(user => sendPlatformEmail({
      to: user.email,
      subject: 'New Living Bells support ticket #' + ticket.id,
      text: (ticket.church?.name || 'A church') + ' submitted support ticket #' + ticket.id + ': ' + title + '. Sign in to the Developer Console to reply.',
      html: '<p><strong>' + escapeEmailHtml(ticket.church?.name || 'A church') + '</strong> submitted support ticket #' + ticket.id + ': <strong>' + escapeEmailHtml(title) + '</strong>.</p><p>Sign in to the Living Bells Developer Console to reply.</p>',
    })))
    res.status(201).json(ticket)
  } catch (error) { next(error) }
})

app.get('/api/support/tickets/:id/messages', async (req, res, next) => {
  try {
    if (!['DEV', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ message: 'Church administrator access is required.' })
    const id = Number(req.params.id)
    const where = req.user.role === 'DEV' ? { id } : { id, churchId: req.user.churchId }
    const ticket = await prisma.supportTicket.findFirst({ where })
    if (!ticket) return res.status(404).json({ message: 'Support ticket not found.' })
    const messages = await prisma.supportTicketMessage.findMany({
      where: { ticketId: id, ...(req.user.role === 'DEV' ? {} : { internal: false }) },
      include: { author: { select: { id: true, name: true, role: true } } },
      orderBy: { createdAt: 'asc' },
    })
    res.json(messages)
  } catch (error) { next(error) }
})

app.post('/api/support/tickets/:id/messages', async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    const body = String(req.body?.body || '').trim()
    const internal = req.user.role === 'DEV' && req.body?.internal === true
    if (!Number.isInteger(id) || id < 1 || body.length < 2 || body.length > 8000) return res.status(400).json({ message: 'A message between 2 and 8000 characters is required.' })
    if (!['DEV', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ message: 'Only church administrators and developers can reply.' })
    const ticket = await prisma.supportTicket.findFirst({ where: req.user.role === 'DEV' ? { id } : { id, churchId: req.user.churchId } })
    if (!ticket) return res.status(404).json({ message: 'Support ticket not found.' })
    const message = await prisma.supportTicketMessage.create({ data: { ticketId: id, authorId: currentUserId(req), body, internal } })
    if (!internal) await prisma.supportTicket.update({ where: { id }, data: { status: req.user.role === 'DEV' ? 'WAITING_FOR_CHURCH' : 'IN_PROGRESS' } })
    if (req.user.role === 'DEV' && !internal) {
      await prisma.notification.create({ data: { userId: ticket.createdById, type: 'SUPPORT_REPLY', title: 'Support replied to your ticket', message: 'A developer replied to your ticket: ' + ticket.title, metadata: { ticketId: id } } })
      const requester = await prisma.user.findUnique({ where: { id: ticket.createdById }, select: { email: true, name: true } })
      if (requester?.email) await sendPlatformEmail({
        to: requester.email,
        subject: 'Living Bells support replied to ticket #' + id,
        text: 'Hello ' + requester.name + ', a developer replied to your support ticket. Sign in to Living Bells to view the reply.',
        html: '<p>Hello ' + escapeEmailHtml(requester.name) + ',</p><p>A developer replied to your support ticket <strong>' + escapeEmailHtml(ticket.title) + '</strong>.</p><p>Sign in to Living Bells to view the reply.</p>',
      }).catch(() => false)
    }
    res.status(201).json(message)
  } catch (error) { next(error) }
})

app.patch('/api/dev/support/tickets/:id', requireDevReady, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    const status = String(req.body?.status || '').toUpperCase()
    const priority = String(req.body?.priority || '').toUpperCase()
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid ticket id.' })
    if (!['OPEN', 'IN_PROGRESS', 'WAITING_FOR_CHURCH', 'RESOLVED', 'CLOSED'].includes(status)) return res.status(400).json({ message: 'Invalid ticket status.' })
    if (priority && !['LOW', 'NORMAL', 'HIGH', 'URGENT'].includes(priority)) return res.status(400).json({ message: 'Invalid priority.' })
    const ticket = await prisma.supportTicket.update({ where: { id }, data: { status, ...(priority ? { priority } : {}) } })
    res.json(ticket)
  } catch (error) { next(error) }
})

app.use((error, _req, res, _next) => {
  if (error?.code === 'CORS_ORIGIN_DENIED') return res.status(403).json({ message: 'This origin is not allowed to access the Living Bells API.' })
  if (error?.code === 'TENANT_RELATION_FORBIDDEN') return res.status(403).json({ message: 'A related record does not belong to this church.' })
  console.error(error)
  res.status(500).json({ message: 'Internal server error' })
})

async function ensureDevAdmin() {
  const email = String(process.env.DEV_ADMIN_EMAIL || '').trim().toLowerCase()
  const password = String(process.env.DEV_ADMIN_PASSWORD || '')
  const name = String(process.env.DEV_ADMIN_NAME || 'Living Bells Developer').trim()
  if (!email || !password) {
    console.log('Developer account initialization skipped: configure DEV_ADMIN_EMAIL and DEV_ADMIN_PASSWORD to seed this account.')
    return
  }

  const existing = await prisma.user.findUnique({ where: { email } })
  if (existing) {
    if (existing.role !== 'DEV') {
      console.warn(`DEV_ADMIN_EMAIL is already used by a non-developer account: ${email}`)
    } else if (process.env.DEV_REARM_SETUP === 'true') {
      // Never overwrite a persisted Developer password during startup. This legacy
      // flag caused password resets on every restart while it remained enabled.
      console.warn('DEV_REARM_SETUP is ignored; use the explicit Developer recovery flow instead.')
    }
    return
  }

  if (password.length < 8) {
    throw new Error('DEV_ADMIN_PASSWORD must be at least 8 characters')
  }

  const passwordHash = await bcrypt.hash(password, 12)
  await prisma.user.create({
    data: { name, email, passwordHash, role: 'DEV', emailVerifiedAt: new Date(), isActive: true, mustChangePassword: true },
  })
  console.log(`Developer account initialized: ${email}`)
}

const server = app.listen(PORT, async () => {
  try {
    await ensureDevAdmin()
    console.log(`Living Bells backend running on http://localhost:${PORT}`)
  } catch (error) {
    console.error('Developer account initialization failed:', error)
  }
})

const shutdown = async () => {
  await prisma.$disconnect()
  server.close(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
