const crypto = require('crypto')
const Database = require('../Database')
const Logger = require('../Logger')
const TokenManager = require('../auth/TokenManager')
const { buildFaultXml, sendSoapResponse } = require('./SoapMiddleware')

// Cache successful password validations to skip bcrypt on repeat logins.
// Key: sha256 of `${username}\0${password}` so plaintext passwords are never held in memory.
const authCache = new Map()
const CACHE_TTL_MS = 5 * 60 * 1000

// Sonos persists the sessionId from getSessionId and replays it on every request.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

// Media URLs are fetched by Sonos over plain GET without SOAP credentials, so they
// carry a signed, expiring token instead. TTL must outlast playback of a full track.
const MEDIA_TOKEN_TTL_MS = 24 * 60 * 60 * 1000

const cleanup = setInterval(() => {
  const now = Date.now()
  for (const [key, entry] of authCache) {
    if (entry.expiresAt <= now) authCache.delete(key)
  }
}, CACHE_TTL_MS)
cleanup.unref()

function cacheKey(username, password) {
  return crypto.createHash('sha256').update(`${username}\0${password}`).digest('hex')
}

function sendLoginFault(res, message) {
  res.status(500).set('Content-Type', 'text/xml').send(buildFaultXml('Client.LoginUnauthorized', message))
}

// Tells Sonos the sessionId is no longer valid so it re-runs getSessionId.
function sendSessionFault(res) {
  res.status(500).set('Content-Type', 'text/xml').send(buildFaultXml('Client.SessionIdInvalid', 'Session expired'))
}

/**
 * Validates a username/password against ABS, with a short-lived cache to avoid
 * bcrypt on every call. Logs failures like the main local auth strategy.
 *
 * @returns {Promise<import('../models/User')|null>}
 */
async function validateCredentials(localAuthStrategy, req, rawUsername, password) {
  const username = rawUsername.toLowerCase()
  const key = cacheKey(username, password)
  const cached = authCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.user

  let user
  try {
    user = await Database.userModel.getUserByUsername(username)
  } catch (err) {
    Logger.error('[SmapiAuth] DB error:', err)
    return null
  }

  if (!user || !user.isActive) {
    localAuthStrategy.logFailedLoginAttempt(req, username, user ? 'User is not active' : 'User not found')
    return null
  }

  let valid = false
  try {
    valid = await localAuthStrategy.comparePassword(password, user)
  } catch (err) {
    Logger.error('[SmapiAuth] compare error:', err)
  }

  if (!valid) {
    localAuthStrategy.logFailedLoginAttempt(req, user.username, 'Invalid password')
    return null
  }

  authCache.set(key, { user, expiresAt: Date.now() + CACHE_TTL_MS })
  return user
}

// getSessionId authenticates with username/password sent as method params and
// returns an opaque sessionId Sonos replays on subsequent requests.
async function handleGetSessionId(localAuthStrategy, req, res) {
  const username = typeof req.smapiParams.username === 'string' ? req.smapiParams.username : null
  const password = typeof req.smapiParams.password === 'string' ? req.smapiParams.password : ''
  if (!username) {
    localAuthStrategy.logFailedLoginAttempt(req, username, 'Missing credentials')
    return sendLoginFault(res, 'Username/password not recognized')
  }
  const user = await validateCredentials(localAuthStrategy, req, username, password)
  if (!user) return sendLoginFault(res, 'Username/password not recognized')
  return sendSoapResponse(res, 'getSessionId', signSessionId(user))
}

function signSessionId(user) {
  const payload = `${user.id}.${Date.now() + SESSION_TTL_MS}`
  const sig = crypto.createHmac('sha256', TokenManager.TokenSecret).update(payload).digest('hex')
  return Buffer.from(`${payload}.${sig}`).toString('base64url')
}

/**
 * @returns {string|null} userId if the sessionId is valid and unexpired
 */
function verifySessionId(sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return null
  const decoded = Buffer.from(sessionId, 'base64url').toString('utf8')
  const parts = decoded.split('.')
  if (parts.length !== 3) return null
  const [userId, expStr, sig] = parts
  const exp = Number(expStr)
  if (!Number.isFinite(exp) || exp < Date.now()) return null
  const expected = crypto.createHmac('sha256', TokenManager.TokenSecret).update(`${userId}.${expStr}`).digest('hex')
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  return userId
}

/**
 * Builds the SMAPI auth middleware. getSessionId self-authenticates; all other
 * methods require a valid sessionId, falling back to header username/password.
 * Attaches the user to req.smapiUser on success.
 *
 * @param {import('../auth/LocalAuthStrategy')} localAuthStrategy
 * @returns {import('express').RequestHandler}
 */
function createSmapiAuth(localAuthStrategy) {
  return async function smapiAuth(req, res, next) {
    if (req.smapiMethod === 'getSessionId') {
      return handleGetSessionId(localAuthStrategy, req, res)
    }

    const creds = req.smapiCredentials || {}

    if (creds.sessionId) {
      const userId = verifySessionId(creds.sessionId)
      if (!userId) {
        localAuthStrategy.logFailedLoginAttempt(req, null, 'Invalid session')
        return sendSessionFault(res)
      }
      let user
      try {
        user = await Database.userModel.getUserById(userId)
      } catch (err) {
        Logger.error('[SmapiAuth] DB error:', err)
        return sendLoginFault(res, 'Internal error')
      }
      if (!user || !user.isActive) {
        localAuthStrategy.logFailedLoginAttempt(req, userId, 'Session user not active')
        return sendSessionFault(res)
      }
      req.smapiUser = user
      return next()
    }

    if (creds.username && creds.password != null) {
      const user = await validateCredentials(localAuthStrategy, req, creds.username, creds.password)
      if (!user) return sendLoginFault(res, 'Username/password not recognized')
      req.smapiUser = user
      return next()
    }

    localAuthStrategy.logFailedLoginAttempt(req, creds.username, 'Missing credentials')
    return sendLoginFault(res, 'Credentials required')
  }
}

function signMediaToken(itemId, ino, exp) {
  return crypto.createHmac('sha256', TokenManager.TokenSecret).update(`${itemId}:${ino}:${exp}`).digest('hex')
}

/**
 * @returns {boolean} true if the token matches and has not expired
 */
function verifyMediaToken(itemId, ino, exp, token) {
  if (!token || !exp) return false
  const expNum = Number(exp)
  if (!Number.isFinite(expNum) || expNum < Date.now()) return false
  const expected = signMediaToken(itemId, ino, exp)
  const a = Buffer.from(String(token))
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/**
 * Builds a signed, expiring media URL for Sonos to GET without SOAP credentials.
 */
function buildMediaUri(baseUrl, itemId, ino) {
  const exp = Date.now() + MEDIA_TOKEN_TTL_MS
  const token = signMediaToken(itemId, ino, exp)
  return `${baseUrl}/smapi/media/${itemId}/${ino}?token=${token}&exp=${exp}`
}

module.exports = { createSmapiAuth, verifyMediaToken, buildMediaUri }
