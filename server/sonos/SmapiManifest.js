const fs = require('fs')
const Path = require('path')
const Logger = require('../Logger')
const escapeForXML = require('../libs/xml/escapeForXML')

// Service descriptor artifacts Sonos fetches when registering the service.
// Schemas are version-specific and finicky; these are best-effort and may need
// tweaks validated against a real Sonos household.

const SERVICE_NAME = 'Audiobookshelf'

// Sonos string ids → keys in the project's client/strings localization files.
const STRING_MAP = {
  search: 'ButtonSearch',
  books: 'LabelBooks',
  podcasts: 'LabelPodcasts'
}

let stringsXmlCache = null

/**
 * Sonos S2 manifest. Declares the SOAP endpoint plus the presentation map and
 * strings table, all as absolute URLs derived from the incoming request.
 */
function buildManifest(baseUrl) {
  return {
    schemaVersion: '1.0',
    manifestVersion: 1,
    endpoints: [
      {
        type: 'service',
        uri: `${baseUrl}/smapi`,
        secureUri: `${baseUrl}/smapi`,
        strings: { uri: `${baseUrl}/smapi/strings`, version: '1' },
        presentationMap: { uri: `${baseUrl}/smapi/presentationmap`, version: '1' }
      }
    ],
    capabilities: ['search', 'extendedMD'],
    policy: { auth: 'UserId', pollInterval: 60 }
  }
}

// Canonical SMAPI presentation map. The Search categories' ids are passed back
// as the `id` param to SmapiController.search. NowPlaying maps the metadata to
// the player display. Icon-size and rating maps are intentionally omitted: they
// require cover-size variants / a rateItem endpoint we don't expose, and adding
// them without backing would break rendering.
function presentationMapXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<Presentation>
  <PresentationMap type="Search">
    <Match>
      <SearchCategories>
        <Category id="books"/>
        <Category id="podcasts"/>
      </SearchCategories>
    </Match>
  </PresentationMap>
  <PresentationMap type="NowPlaying">
    <Match>
      <DisplayType>SHORT</DisplayType>
    </Match>
  </PresentationMap>
</Presentation>`
}

// Sonos lang codes are region-cased (en-US); ABS files are lowercased (en-us.json).
function toSonosLang(fileBase) {
  const parts = fileBase.split('-')
  return parts.length === 2 ? `${parts[0]}-${parts[1].toUpperCase()}` : fileBase
}

function buildStringsXml() {
  const dir = Path.join(global.appRoot, 'client/strings')
  let files
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
  } catch (err) {
    Logger.warn(`[SmapiManifest] client/strings unavailable, using fallback strings: ${err.message}`)
    return fallbackStringsXml()
  }

  const tables = []
  for (const file of files) {
    let strings
    try {
      strings = JSON.parse(fs.readFileSync(Path.join(dir, file), 'utf8'))
    } catch {
      continue
    }
    const lang = toSonosLang(Path.basename(file, '.json'))
    const lines = [`    <string stringId="ServiceName">${SERVICE_NAME}</string>`]
    for (const [sonosId, absKey] of Object.entries(STRING_MAP)) {
      const val = strings[absKey]
      if (typeof val === 'string' && val) {
        lines.push(`    <string stringId="${sonosId}">${escapeForXML(val)}</string>`)
      }
    }
    tables.push(`  <stringtable rev="1" xml:lang="${lang}">\n${lines.join('\n')}\n  </stringtable>`)
  }

  if (!tables.length) return fallbackStringsXml()
  return `<?xml version="1.0" encoding="utf-8"?>\n<stringtables xmlns="http://sonos.com/sonosapi">\n${tables.join('\n')}\n</stringtables>`
}

function fallbackStringsXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<stringtables xmlns="http://sonos.com/sonosapi">
  <stringtable rev="1" xml:lang="en-US">
    <string stringId="ServiceName">${SERVICE_NAME}</string>
    <string stringId="search">Search</string>
    <string stringId="books">Books</string>
    <string stringId="podcasts">Podcasts</string>
  </stringtable>
</stringtables>`
}

function stringsXml() {
  if (!stringsXmlCache) stringsXmlCache = buildStringsXml()
  return stringsXmlCache
}

module.exports = { buildManifest, presentationMapXml, stringsXml }
