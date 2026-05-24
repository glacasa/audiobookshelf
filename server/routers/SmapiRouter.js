const express = require('express')
const Path = require('path')
const { rateLimit } = require('express-rate-limit')
const Database = require('../Database')
const Logger = require('../Logger')
const requestIp = require('../libs/requestIp')
const SmapiController = require('../sonos/SmapiController')
const { createSmapiAuth, verifyMediaToken } = require('../sonos/SmapiAuth')
const { parseSoap, buildFaultXml, getBaseUrl } = require('../sonos/SoapMiddleware')
const { buildManifest, presentationMapXml, stringsXml } = require('../sonos/SmapiManifest')

class SmapiRouter {
  /**
   * @param {import('../Auth')} auth
   */
  constructor(auth) {
    this.auth = auth
    this.router = express.Router()
    this.init()
  }

  init() {
    // Credentials ride on every SMAPI request, so each one is an auth attempt.
    // Only failed responses count (skipSuccessfulRequests) so normal browsing
    // is never throttled, while brute-force and bcrypt CPU floods are bounded.
    const loginLimiter = rateLimit({
      windowMs: 10 * 60 * 1000,
      max: 20,
      skipSuccessfulRequests: true,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: (req) => requestIp.getClientIp(req) || req.ip,
      handler: (req, res) => res.status(429).set('Content-Type', 'text/xml').send(buildFaultXml('Client.LoginUnauthorized', 'Too many login attempts'))
    })

    const smapiAuth = createSmapiAuth(this.auth.localAuthStrategy)

    this.router.post('/', loginLimiter, express.text({ type: 'text/xml', limit: '1mb' }), parseSoap, smapiAuth, SmapiController.handle.bind(SmapiController))
    this.router.get('/media/:itemId/:ino', this.serveMedia.bind(this))

    // Service descriptor — fetched by Sonos during setup, before login, so unauthenticated.
    this.router.get('/manifest', (req, res) => res.json(buildManifest(getBaseUrl(req))))
    this.router.get('/presentationmap', (req, res) => res.set('Content-Type', 'text/xml').send(presentationMapXml()))
    this.router.get('/strings', (req, res) => res.set('Content-Type', 'text/xml').send(stringsXml()))
  }

  /**
   * GET /smapi/media/:itemId/:ino?token=&exp=
   * Serves audio files for Sonos playback. Sonos GETs these without SOAP
   * credentials, so access is gated by a signed, expiring token minted in getMediaURI.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async serveMedia(req, res) {
    const { itemId, ino } = req.params
    const { token, exp } = req.query
    if (!verifyMediaToken(itemId, ino, exp, token)) return res.sendStatus(403)
    try {
      const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
      if (!libraryItem) return res.sendStatus(404)

      let filePath = null
      let mimeType = 'audio/mpeg'

      if (libraryItem.mediaType === 'book') {
        const af = libraryItem.media.includedAudioFiles?.find((f) => f.ino === ino)
        if (!af) return res.sendStatus(404)
        filePath = af.metadata.path
        mimeType = af.mimeType
      } else if (libraryItem.mediaType === 'podcast') {
        const ep = libraryItem.media.podcastEpisodes?.find((e) => e.audioFile?.ino === ino)
        if (!ep) return res.sendStatus(404)
        filePath = ep.audioFile.metadata.path
        mimeType = ep.audioFile.mimeType || mimeType
      } else {
        return res.sendStatus(400)
      }

      if (!filePath) return res.sendStatus(404)

      res.set('Content-Type', mimeType)
      res.sendFile(Path.resolve(filePath))
    } catch (err) {
      Logger.error(`[SmapiRouter] serveMedia error for item ${itemId}:`, err)
      res.sendStatus(500)
    }
  }
}

module.exports = SmapiRouter
