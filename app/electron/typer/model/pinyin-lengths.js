'use strict'

// Unicode 17.0.0 Unihan kTGH / kTGHZ2013, first-level 3500 common chars.
// UAX #38: https://www.unicode.org/reports/tr38/
// Unicode License V3 notice is shipped at the app root: UNICODE-LICENSE.txt.
// A polyphonic character has no context-selected reading in this table.
const table = require('./pinyin-lengths-uni17.json')
const lengths = new Map(Object.entries(table.groups).flatMap(([key, chars]) =>
  [...chars].map((ch) => [ch, key.split(',').map(Number)])))

function unambiguousGroupLength(chars, start, count) {
  let sum = 0
  for (let i = start; i < start + count; i++) {
    const candidates = lengths.get(chars[i])
    if (!candidates || candidates.length !== 1) return null
    sum += candidates[0]
  }
  return sum
}

module.exports = { table, lengths, unambiguousGroupLength }
