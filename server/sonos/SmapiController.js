const Database = require('../Database')
const Logger = require('../Logger')
const escapeForXML = require('../libs/xml/escapeForXML')
const libraryItemFilters = require('../utils/queries/libraryItemFilters')
const { sendSoapResponse, sendSoapFault, sendGetMediaURIResponse, getBaseUrl } = require('./SoapMiddleware')
const { buildMediaUri } = require('./SmapiAuth')

class SmapiController {
  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async handle(req, res) {
    const method = req.smapiMethod
    Logger.debug(`[SmapiController] ${method}`, req.smapiParams)
    try {
      switch (method) {
        case 'getMetadata':
          return await this.getMetadata(req, res)
        case 'getMediaMetadata':
          return await this.getMediaMetadata(req, res)
        case 'getExtendedMetadata':
          return await this.getExtendedMetadata(req, res)
        case 'getScrollIndices':
          return await this.getScrollIndices(req, res)
        case 'getMediaURI':
          return await this.getMediaURI(req, res)
        case 'getLastUpdate':
          return await this.getLastUpdate(req, res)
        case 'search':
          return await this.search(req, res)
        case 'reportPlaySeconds':
        case 'reportPlayStatus':
        case 'reportStatus':
          return await this.reportPlay(req, res)
        default:
          Logger.warn(`[SmapiController] Unhandled method: ${method}`)
          return sendSoapFault(res, 'Client', `Unknown method: ${method}`)
      }
    } catch (err) {
      Logger.error(`[SmapiController] Error in ${method}:`, err)
      sendSoapFault(res, 'Server', 'Internal error')
    }
  }

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getMetadata(req, res) {
    const id = req.smapiParams.id || 'root'
    const indexParsed = parseInt(req.smapiParams.index)
    const countParsed = parseInt(req.smapiParams.count)
    const index = Number.isFinite(indexParsed) ? indexParsed : 0
    const count = Number.isFinite(countParsed) && countParsed > 0 ? countParsed : 100

    if (id === 'root') {
      return sendSoapResponse(res, 'getMetadata', this._rootXml())
    }

    if (id === 'books' || id === 'podcasts') {
      const libs = await this._accessibleLibraries(req.smapiUser, id === 'books' ? 'book' : 'podcast')
      const page = libs.slice(index, index + count)
      const xml = this._paginatedXml(page.length, index, libs.length, page.map((l) => this._libraryCollectionXml(l)).join('\n'))
      return sendSoapResponse(res, 'getMetadata', xml)
    }

    if (id.startsWith('lib:')) {
      return await this._getLibraryItems(req, res, id.slice(4), index, count)
    }

    if (id.startsWith('book:')) {
      return await this._getBookTracks(req, res, id.slice(5), index, count)
    }

    if (id.startsWith('podcast:')) {
      return await this._getPodcastEpisodes(req, res, id.slice(8), index, count)
    }

    return sendSoapFault(res, 'Client', `Unknown id: ${id}`)
  }

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getMediaMetadata(req, res) {
    const id = req.smapiParams.id || ''
    const xml = await this._resolveMediaMetadata(id, this._baseUrl(req), req.smapiUser)
    if (!xml) return sendSoapFault(res, 'Client', `Unknown id: ${id}`)
    return sendSoapResponse(res, 'getMediaMetadata', xml)
  }

  /**
   * Builds the <mediaMetadata> for a track or episode id, shared by
   * getMediaMetadata and getExtendedMetadata. Returns null if not found or the
   * user may not access the item.
   */
  async _resolveMediaMetadata(id, baseUrl, user) {
    if (id.startsWith('track:')) {
      const [, itemId, ino] = id.split(':')
      const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
      if (!libraryItem || !user?.checkCanAccessLibraryItem(libraryItem)) return null
      const af = libraryItem.media.includedAudioFiles?.find((f) => f.ino === ino)
      if (!af) return null
      const authors = libraryItem.media.authors?.map((a) => a.name).join(', ') || ''
      return `<mediaMetadata>${this._trackMetadataXml({ id, title: af.metadata.filename, mimeType: af.mimeType, duration: Math.floor(af.duration || 0), album: libraryItem.media.title, albumId: `book:${itemId}`, artist: authors, coverUri: `${baseUrl}/api/items/${itemId}/cover` })}</mediaMetadata>`
    }

    if (id.startsWith('episode:')) {
      const [, itemId, episodeId] = id.split(':')
      const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
      if (!libraryItem || !user?.checkCanAccessLibraryItem(libraryItem)) return null
      const episode = libraryItem.media.podcastEpisodes?.find((ep) => ep.id === episodeId)
      if (!episode) return null
      return `<mediaMetadata>${this._trackMetadataXml({ id, title: episode.title, mimeType: episode.audioFile?.mimeType || 'audio/mpeg', duration: Math.floor(episode.duration || 0), album: libraryItem.media.title, albumId: `podcast:${itemId}`, artist: libraryItem.media.author || '', coverUri: `${baseUrl}/api/items/${itemId}/cover` })}</mediaMetadata>`
    }

    return null
  }

  /**
   * SMAPI getExtendedMetadata. Adds a description summary to book/podcast
   * collections; delegates tracks/episodes to the shared metadata builder.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getExtendedMetadata(req, res) {
    const id = req.smapiParams.id || ''
    const baseUrl = this._baseUrl(req)

    if (id.startsWith('book:') || id.startsWith('podcast:')) {
      const itemId = id.split(':')[1]
      const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
      if (!libraryItem || !req.smapiUser?.checkCanAccessLibraryItem(libraryItem)) return sendSoapFault(res, 'Client', 'Item not found')
      const coverUri = `${baseUrl}/api/items/${itemId}/cover`
      const summary = this._plainText(libraryItem.media.description)
      let xml
      if (id.startsWith('book:')) {
        const authors = libraryItem.media.authors?.map((a) => a.name).join(', ') || ''
        xml = this._audiobookCollectionXml({ id, title: libraryItem.media.title, artist: authors, coverUri, summary })
      } else {
        xml = this._podcastCollectionXml({ id, title: libraryItem.media.title, artist: libraryItem.media.author || '', coverUri, summary })
      }
      return sendSoapResponse(res, 'getExtendedMetadata', xml)
    }

    const metaXml = await this._resolveMediaMetadata(id, baseUrl, req.smapiUser)
    if (!metaXml) return sendSoapFault(res, 'Client', `Unknown id: ${id}`)
    return sendSoapResponse(res, 'getExtendedMetadata', metaXml)
  }

  /**
   * SMAPI getScrollIndices. Returns "char,offset" pairs over a library's
   * title-sorted items so Sonos can fast-scroll alphabetically.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getScrollIndices(req, res) {
    const id = req.smapiParams.id || ''
    if (!id.startsWith('lib:')) return sendSoapResponse(res, 'getScrollIndices', '')

    const library = await Database.libraryModel.findByPk(id.slice(4))
    if (!library) return sendSoapFault(res, 'Client', 'Library not found')
    if (!req.smapiUser?.checkCanAccessLibrary(library.id)) return sendSoapFault(res, 'Client', 'Library not found')

    let titles
    if (library.mediaType === 'book') {
      const items = await Database.libraryItemModel.findAll({ where: { libraryId: library.id, mediaType: 'book' }, include: [{ model: Database.bookModel, attributes: ['title'] }], order: [[Database.bookModel, 'title', 'ASC']] })
      titles = items.map((li) => li.book?.title || '')
    } else if (library.mediaType === 'podcast') {
      const items = await Database.libraryItemModel.findAll({ where: { libraryId: library.id, mediaType: 'podcast' }, include: [{ model: Database.podcastModel, attributes: ['title'] }], order: [[Database.podcastModel, 'title', 'ASC']] })
      titles = items.map((li) => li.podcast?.title || '')
    } else {
      return sendSoapResponse(res, 'getScrollIndices', '')
    }

    return sendSoapResponse(res, 'getScrollIndices', this._scrollIndices(titles))
  }

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getMediaURI(req, res) {
    const id = req.smapiParams.id || ''
    const baseUrl = this._baseUrl(req)

    if (id.startsWith('track:')) {
      const [, itemId, ino] = id.split(':')
      const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
      if (!libraryItem || !req.smapiUser?.checkCanAccessLibraryItem(libraryItem)) return sendSoapFault(res, 'Client', 'Item not found')
      const af = libraryItem.media.includedAudioFiles?.find((f) => f.ino === ino)
      if (!af) return sendSoapFault(res, 'Client', 'Track not found')
      const uri = buildMediaUri(baseUrl, itemId, ino)
      const offsetMillis = await this._resumeOffsetForTrack(req.smapiUser, libraryItem, ino)
      return sendGetMediaURIResponse(res, uri, id, offsetMillis)
    }

    if (id.startsWith('episode:')) {
      const [, itemId, episodeId] = id.split(':')
      const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
      if (!libraryItem || !req.smapiUser?.checkCanAccessLibraryItem(libraryItem)) return sendSoapFault(res, 'Client', 'Item not found')
      const episode = libraryItem.media.podcastEpisodes?.find((ep) => ep.id === episodeId)
      if (!episode || !episode.audioFile) return sendSoapFault(res, 'Client', 'Episode not found')
      const uri = buildMediaUri(baseUrl, itemId, episode.audioFile.ino)
      const offsetMillis = await this._resumeOffsetForEpisode(req.smapiUser, episode)
      return sendGetMediaURIResponse(res, uri, id, offsetMillis)
    }

    return sendSoapFault(res, 'Client', `Unknown id: ${id}`)
  }

  /**
   * SMAPI search. The category id selects the media type ('podcasts' → podcasts,
   * anything else → books); results map to the same collections as getMetadata.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async search(req, res) {
    const id = req.smapiParams.id || ''
    const term = (typeof req.smapiParams.term === 'string' ? req.smapiParams.term : '').trim()
    const indexParsed = parseInt(req.smapiParams.index)
    const countParsed = parseInt(req.smapiParams.count)
    const index = Number.isFinite(indexParsed) ? indexParsed : 0
    const count = Number.isFinite(countParsed) && countParsed > 0 ? countParsed : 100

    if (!term) {
      return sendSoapResponse(res, 'search', this._paginatedXml(0, index, 0, ''))
    }

    const baseUrl = this._baseUrl(req)
    const mediaType = id === 'podcasts' ? 'podcast' : 'book'
    const libraries = await this._accessibleLibraries(req.smapiUser, mediaType)

    const collections = []
    for (const library of libraries) {
      const matches = await libraryItemFilters.search(req.smapiUser, library, term, index + count)
      const items = mediaType === 'book' ? matches.book : matches.podcast
      for (const match of items || []) {
        const li = match.libraryItem
        const meta = li.media?.metadata || {}
        const coverUri = `${baseUrl}/api/items/${li.id}/cover`
        if (mediaType === 'book') {
          collections.push(this._audiobookCollectionXml({ id: `book:${li.id}`, title: meta.title || li.id, artist: meta.authorName || '', coverUri }))
        } else {
          collections.push(this._podcastCollectionXml({ id: `podcast:${li.id}`, title: meta.title || li.id, artist: meta.author || '', coverUri }))
        }
      }
    }

    const page = collections.slice(index, index + count)
    return sendSoapResponse(res, 'search', this._paginatedXml(page.length, index, collections.length, page.join('\n')))
  }

  /**
   * Persists playback position back to ABS so progress syncs across devices and resumes.
   * Sonos reports per-track offsets; for books these map onto the book's absolute time.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async reportPlay(req, res) {
    const method = req.smapiMethod
    const id = req.smapiParams.id || ''
    const offsetMillis = parseInt(req.smapiParams.offsetMillis)
    if (req.smapiUser && id && Number.isFinite(offsetMillis) && offsetMillis >= 0) {
      try {
        await this._saveProgress(req.smapiUser, id, offsetMillis)
      } catch (err) {
        Logger.error('[SmapiController] reportPlay save error:', err)
      }
    }
    return sendSoapResponse(res, method, '')
  }

  async _saveProgress(user, id, offsetMillis) {
    const offsetSec = offsetMillis / 1000

    if (id.startsWith('track:')) {
      const [, itemId, ino] = id.split(':')
      const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
      if (!libraryItem || libraryItem.mediaType !== 'book' || !user?.checkCanAccessLibraryItem(libraryItem)) return
      const track = libraryItem.media.getTracklist(itemId).find((t) => t.ino === ino)
      if (!track) return
      await user.createUpdateMediaProgressFromPayload({
        libraryItemId: itemId,
        currentTime: track.startOffset + offsetSec,
        duration: libraryItem.media.duration
      })
    } else if (id.startsWith('episode:')) {
      const [, itemId, episodeId] = id.split(':')
      const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
      if (!libraryItem || libraryItem.mediaType !== 'podcast' || !user?.checkCanAccessLibraryItem(libraryItem)) return
      const episode = libraryItem.media.podcastEpisodes?.find((ep) => ep.id === episodeId)
      if (!episode) return
      await user.createUpdateMediaProgressFromPayload({
        episodeId,
        currentTime: offsetSec,
        duration: episode.duration
      })
    }
  }

  async _resumeOffsetForTrack(user, libraryItem, ino) {
    if (!user) return 0
    const progress = await Database.mediaProgressModel.findOne({ where: { userId: user.id, mediaItemId: libraryItem.media.id } })
    if (!progress || progress.isFinished || !progress.currentTime) return 0
    const track = libraryItem.media.getTracklist(libraryItem.id).find((t) => t.ino === ino)
    if (!track) return 0
    const offsetInTrack = progress.currentTime - track.startOffset
    if (offsetInTrack > 0 && offsetInTrack < track.duration) return Math.floor(offsetInTrack * 1000)
    return 0
  }

  async _resumeOffsetForEpisode(user, episode) {
    if (!user) return 0
    const progress = await Database.mediaProgressModel.findOne({ where: { userId: user.id, mediaItemId: episode.id } })
    if (!progress || progress.isFinished || !progress.currentTime) return 0
    if (episode.duration && progress.currentTime >= episode.duration) return 0
    return Math.floor(progress.currentTime * 1000)
  }

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getLastUpdate(req, res) {
    const ts = String(Date.now())
    sendSoapResponse(res, 'getLastUpdate', `<catalog>${ts}</catalog><favorites>${ts}</favorites><pollInterval>60</pollInterval>`)
  }

  // ─── Private helpers ────────────────────────────────────────────────────────

  async _accessibleLibraries(user, mediaType) {
    const libs = await Database.libraryModel.findAll({ where: { mediaType } })
    return libs.filter((l) => user?.checkCanAccessLibrary(l.id))
  }

  async _getLibraryItems(req, res, libraryId, index, count) {
    const baseUrl = this._baseUrl(req)
    const library = await Database.libraryModel.findByPk(libraryId)
    if (!library) return sendSoapFault(res, 'Client', 'Library not found')
    if (!req.smapiUser?.checkCanAccessLibrary(libraryId)) return sendSoapFault(res, 'Client', 'Library not found')

    const total = await Database.libraryItemModel.count({ where: { libraryId, mediaType: library.mediaType } })

    if (library.mediaType === 'book') {
      const items = await Database.libraryItemModel.findAll({
        where: { libraryId, mediaType: 'book' },
        include: [{ model: Database.bookModel, attributes: ['title', 'coverPath'], include: [{ model: Database.authorModel, attributes: ['name'], through: { attributes: [] } }] }],
        limit: count,
        offset: index,
        order: [[Database.bookModel, 'title', 'ASC']]
      })
      const xml = items
        .map((li) => {
          const authors = li.book?.authors?.map((a) => a.name).join(', ') || ''
          return this._audiobookCollectionXml({ id: `book:${li.id}`, title: li.book?.title || li.id, artist: authors, coverUri: `${baseUrl}/api/items/${li.id}/cover` })
        })
        .join('\n')
      return sendSoapResponse(res, 'getMetadata', this._paginatedXml(items.length, index, total, xml))
    }

    if (library.mediaType === 'podcast') {
      const items = await Database.libraryItemModel.findAll({
        where: { libraryId, mediaType: 'podcast' },
        include: [{ model: Database.podcastModel, attributes: ['title', 'coverPath', 'author'] }],
        limit: count,
        offset: index,
        order: [[Database.podcastModel, 'title', 'ASC']]
      })
      const xml = items
        .map((li) => {
          return this._podcastCollectionXml({ id: `podcast:${li.id}`, title: li.podcast?.title || li.id, artist: li.podcast?.author || '', coverUri: `${baseUrl}/api/items/${li.id}/cover` })
        })
        .join('\n')
      return sendSoapResponse(res, 'getMetadata', this._paginatedXml(items.length, index, total, xml))
    }

    return sendSoapFault(res, 'Client', 'Unsupported library type')
  }

  async _getBookTracks(req, res, itemId, index, count) {
    const baseUrl = this._baseUrl(req)
    const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
    if (!libraryItem || !req.smapiUser?.checkCanAccessLibraryItem(libraryItem)) return sendSoapFault(res, 'Client', 'Item not found')

    const audioFiles = libraryItem.media.includedAudioFiles || []
    const authors = libraryItem.media.authors?.map((a) => a.name).join(', ') || ''
    const page = audioFiles.slice(index, index + count)
    const xml = page
      .map((af) => {
        return this._trackXml({ id: `track:${itemId}:${af.ino}`, title: af.metadata.filename, mimeType: af.mimeType, duration: Math.floor(af.duration || 0), album: libraryItem.media.title, albumId: `book:${itemId}`, artist: authors, coverUri: `${baseUrl}/api/items/${itemId}/cover` })
      })
      .join('\n')
    return sendSoapResponse(res, 'getMetadata', this._paginatedXml(page.length, index, audioFiles.length, xml))
  }

  async _getPodcastEpisodes(req, res, itemId, index, count) {
    const baseUrl = this._baseUrl(req)
    const libraryItem = await Database.libraryItemModel.getExpandedById(itemId)
    if (!libraryItem || !req.smapiUser?.checkCanAccessLibraryItem(libraryItem)) return sendSoapFault(res, 'Client', 'Item not found')

    const episodes = libraryItem.media.podcastEpisodes || []
    const page = episodes.slice(index, index + count)
    const xml = page
      .map((ep) => {
        return this._trackXml({ id: `episode:${itemId}:${ep.id}`, title: ep.title, mimeType: ep.audioFile?.mimeType || 'audio/mpeg', duration: Math.floor(ep.duration || 0), album: libraryItem.media.title, albumId: `podcast:${itemId}`, artist: libraryItem.media.author || '', coverUri: `${baseUrl}/api/items/${itemId}/cover` })
      })
      .join('\n')
    return sendSoapResponse(res, 'getMetadata', this._paginatedXml(page.length, index, episodes.length, xml))
  }

  _baseUrl(req) {
    return getBaseUrl(req)
  }

  _paginatedXml(count, index, total, content) {
    return `<count>${count}</count><index>${index}</index><total>${total}</total>${content}`
  }

  _rootXml() {
    return this._paginatedXml(
      2,
      0,
      2,
      `
<mediaCollection>
  <id>books</id>
  <itemType>container</itemType>
  <title>Livres audio</title>
  <canPlay>false</canPlay>
  <canEnumerate>true</canEnumerate>
  <canAddToFavorites>false</canAddToFavorites>
</mediaCollection>
<mediaCollection>
  <id>podcasts</id>
  <itemType>container</itemType>
  <title>Podcasts</title>
  <canPlay>false</canPlay>
  <canEnumerate>true</canEnumerate>
  <canAddToFavorites>false</canAddToFavorites>
</mediaCollection>`
    )
  }

  _libraryCollectionXml(library) {
    return `<mediaCollection>
  <id>lib:${escapeForXML(library.id)}</id>
  <itemType>container</itemType>
  <title>${escapeForXML(library.name)}</title>
  <canPlay>false</canPlay>
  <canEnumerate>true</canEnumerate>
  <canAddToFavorites>false</canAddToFavorites>
</mediaCollection>`
  }

  _audiobookCollectionXml({ id, title, artist, coverUri, summary }) {
    return `<mediaCollection>
  <id>${escapeForXML(id)}</id>
  <itemType>audiobook</itemType>
  <title>${escapeForXML(title)}</title>
  <artist>${escapeForXML(artist)}</artist>
  <albumArtURI>${escapeForXML(coverUri)}</albumArtURI>
  <canPlay>false</canPlay>
  <canResume>true</canResume>
  <canEnumerate>true</canEnumerate>
  <canAddToFavorites>false</canAddToFavorites>${this._summaryXml(summary)}
</mediaCollection>`
  }

  _podcastCollectionXml({ id, title, artist, coverUri, summary }) {
    return `<mediaCollection>
  <id>${escapeForXML(id)}</id>
  <itemType>container</itemType>
  <title>${escapeForXML(title)}</title>
  <artist>${escapeForXML(artist)}</artist>
  <albumArtURI>${escapeForXML(coverUri)}</albumArtURI>
  <canPlay>false</canPlay>
  <canEnumerate>true</canEnumerate>
  <canAddToFavorites>false</canAddToFavorites>${this._summaryXml(summary)}
</mediaCollection>`
  }

  _summaryXml(summary) {
    return summary ? `\n  <summary>${escapeForXML(summary)}</summary>` : ''
  }

  // Strips HTML so descriptions render as plain text in Sonos.
  _plainText(text) {
    if (typeof text !== 'string') return ''
    return text
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  // Builds "char,offset" scroll-index pairs over a title-sorted list.
  _scrollIndices(titles) {
    const pairs = []
    let last = null
    titles.forEach((title, i) => {
      let ch = (title.trim()[0] || '#').toUpperCase()
      if (!/[A-Z]/.test(ch)) ch = '#'
      if (ch !== last) {
        pairs.push(`${ch},${i}`)
        last = ch
      }
    })
    return pairs.join(',')
  }

  _trackMetadataXml({ id, title, mimeType, duration, album, albumId, artist, coverUri }) {
    return `<id>${escapeForXML(id)}</id>
  <itemType>track</itemType>
  <title>${escapeForXML(title)}</title>
  <mimeType>${escapeForXML(mimeType)}</mimeType>
  <trackMetadata>
    <album>${escapeForXML(album)}</album>
    <albumId>${escapeForXML(albumId)}</albumId>
    <albumArtURI>${escapeForXML(coverUri)}</albumArtURI>
    <artist>${escapeForXML(artist)}</artist>
    <duration>${duration}</duration>
    <canPlay>true</canPlay>
    <canSkip>true</canSkip>
    <canAddToFavorites>false</canAddToFavorites>
  </trackMetadata>`
  }

  _trackXml(params) {
    return `<mediaMetadata>${this._trackMetadataXml(params)}</mediaMetadata>`
  }
}

module.exports = new SmapiController()
