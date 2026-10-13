'use strict'
// Offline derivation from Unicode 17.0.0 Unihan, Unicode License V3.
// Usage: node tools/build-pinyin-lengths.js Unihan_OtherMappings.txt Unihan_Readings.txt
// Emits JSON to stdout; the caller chooses whether/where to persist it.
const fs = require('node:fs')
function build(mappings, readings) {
  const indexes = new Map(), syllables = new Map()
  for (const line of mappings.split(/\r?\n/)) {
    const match = /^U\+([A-F0-9]+)\tkTGH\t2013:(\d+)$/.exec(line)
    if (match && +match[2] <= 3500) indexes.set(match[1], +match[2])
  }
  for (const line of readings.split(/\r?\n/)) {
    const match = /^U\+([A-F0-9]+)\tkTGHZ2013\t(.+)$/.exec(line)
    if (match) syllables.set(match[1], match[2])
  }
  if (indexes.size !== 3500 || new Set(indexes.values()).size !== 3500) throw new Error('Expected exactly 3500 unique level-one entries')
  const groups = {}
  for (const [cp] of [...indexes].sort((a, b) => a[1] - b[1])) {
    const reading = syllables.get(cp)
    if (!reading) throw new Error(`Missing reading U+${cp}`)
    const lengths = [...new Set(reading.split(' ').map((item) => {
      const text = item.slice(item.indexOf(':') + 1).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      if (!/^[a-z]+$/.test(text)) throw new Error(`Unsupported spelling ${item}`)
      // Tone marks removed; u-diaeresis uses one input letter (v) like u.
      return text.length
    }))].sort((a, b) => a - b).join(',')
    groups[lengths] = (groups[lengths] || '') + String.fromCodePoint(parseInt(cp, 16))
  }
  return { unicodeVersion: '17.0.0', source: 'https://www.unicode.org/Public/17.0.0/ucd/Unihan.zip',
    license: 'Unicode-3.0', membership: 'kTGH 2013:1 through 2013:3500', readings: 'kTGHZ2013',
    policy: 'All distinct toneless full-pinyin lengths retained; no context-dependent reading chosen; no abbreviations or timing parameters', groups }
}
if (require.main === module) {
  const [mappingFile, readingFile] = process.argv.slice(2)
  if (!mappingFile || !readingFile) throw new Error('Pass Unihan_OtherMappings.txt and Unihan_Readings.txt')
  console.log(JSON.stringify(build(fs.readFileSync(mappingFile, 'utf8'), fs.readFileSync(readingFile, 'utf8')), null, 2))
}
module.exports = { build }
