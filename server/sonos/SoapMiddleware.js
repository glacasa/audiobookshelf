const xml2js = require('xml2js')
const escapeForXML = require('../libs/xml/escapeForXML')

// Absolute base URL Sonos must use, honoring reverse-proxy headers and subfolder deploys.
function getBaseUrl(req) {
  const protocol = req.secure || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http'
  return `${protocol}://${req.get('host')}${global.RouterBasePath}`
}

async function parseSoap(req, res, next) {
  try {
    const parsed = await xml2js.parseStringPromise(req.body, { explicitArray: false })
    const envelopeKey = Object.keys(parsed).find((k) => k.endsWith(':Envelope') || k === 'Envelope')
    const envelope = parsed[envelopeKey]
    if (!envelope || typeof envelope !== 'object') throw new Error('Missing Envelope')
    const bodyKey = Object.keys(envelope).find((k) => k.endsWith(':Body') || k === 'Body')
    const bodyEl = envelope[bodyKey]
    if (!bodyEl || typeof bodyEl !== 'object') throw new Error('Missing Body')
    const methodKey = Object.keys(bodyEl).find((k) => k !== '$')
    if (!methodKey) throw new Error('Missing method')
    const methodName = methodKey.includes(':') ? methodKey.split(':').pop() : methodKey
    req.smapiMethod = methodName
    req.smapiParams = bodyEl[methodKey] || {}
    req.smapiCredentials = extractCredentials(envelope)
    next()
  } catch (err) {
    res.status(400).set('Content-Type', 'text/xml').send(buildFaultXml('Client', 'Invalid SOAP envelope'))
  }
}

// Sonos sends credentials in the SOAP <Header><credentials>: a sessionId once
// getSessionId has run, or username/password inside <loginToken> as a fallback.
// Namespace prefixes vary by client, so match on local element names. Returns only
// string values (xml2js yields objects for empty/attributed elements) to keep
// downstream auth from crashing on unexpected types.
function extractCredentials(envelope) {
  const headerKey = Object.keys(envelope).find((k) => localName(k) === 'Header')
  if (!headerKey) return null
  const header = envelope[headerKey]
  if (!header || typeof header !== 'object') return null

  const credsKey = Object.keys(header).find((k) => localName(k) === 'credentials')
  if (!credsKey) return null
  const creds = header[credsKey]
  if (!creds || typeof creds !== 'object') return null

  const result = { sessionId: stringChild(creds, 'sessionId'), username: null, password: null, householdId: null }

  const tokenKey = Object.keys(creds).find((k) => localName(k) === 'loginToken')
  if (tokenKey && creds[tokenKey] && typeof creds[tokenKey] === 'object') {
    const token = creds[tokenKey]
    result.username = stringChild(token, 'username')
    result.password = stringChild(token, 'password')
    result.householdId = stringChild(token, 'householdId')
  }
  return result
}

function stringChild(obj, name) {
  const key = Object.keys(obj).find((k) => localName(k) === name)
  const val = key ? obj[key] : null
  return typeof val === 'string' ? val : null
}

function localName(key) {
  return key.includes(':') ? key.split(':').pop() : key
}

function buildFaultXml(code, message) {
  return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
  <s:Body>
    <s:Fault>
      <faultcode>${code}</faultcode>
      <faultstring>${message}</faultstring>
    </s:Fault>
  </s:Body>
</s:Envelope>`
}

function sendSoapResponse(res, methodName, resultXml) {
  res.set('Content-Type', 'text/xml').send(`<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="http://www.sonos.com/Services/1.1">
  <s:Body>
    <tns:${methodName}Response>
      <${methodName}Result>
        ${resultXml}
      </${methodName}Result>
    </tns:${methodName}Response>
  </s:Body>
</s:Envelope>`)
}

function sendSoapFault(res, code, message) {
  res.status(500).set('Content-Type', 'text/xml').send(buildFaultXml(code, message))
}

// getMediaURI has a richer response than the generic Result wrapper: positionInformation
// is a sibling of getMediaURIResult and tells Sonos where to resume playback.
function sendGetMediaURIResponse(res, uri, positionId, offsetMillis) {
  let positionXml = ''
  if (offsetMillis > 0) {
    positionXml = `
      <positionInformation>
        <id>${escapeForXML(positionId)}</id>
        <index>0</index>
        <offsetMillis>${offsetMillis}</offsetMillis>
      </positionInformation>`
  }
  res.set('Content-Type', 'text/xml').send(`<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="http://www.sonos.com/Services/1.1">
  <s:Body>
    <tns:getMediaURIResponse>
      <tns:getMediaURIResult>${escapeForXML(uri)}</tns:getMediaURIResult>${positionXml}
    </tns:getMediaURIResponse>
  </s:Body>
</s:Envelope>`)
}

module.exports = { parseSoap, getBaseUrl, buildFaultXml, sendSoapResponse, sendSoapFault, sendGetMediaURIResponse }
