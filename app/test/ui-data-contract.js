'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { sanitize } = require('../electron/typer/model/text')
const source = fs.readFileSync(path.join(__dirname, '../src/App.vue'), 'utf8')
const readComputed = (name) => source.slice(source.indexOf(`const ${name} = computed(`), source.indexOf('\n})', source.indexOf(`const ${name} = computed(`)) + 3)
const raw = 'a\r\nb\u200bc😀'
const clean = sanitize(raw).text
const context = {
  computed: (fn) => ({ get value() { return fn() } }),
  displayedText: { value: clean }, runInfo: { value: { total: [...clean].length } },
  text: { value: raw }, typedChars: { value: 3 }, busy: { value: true },
  durationResult: { value: null }, previewEstimateMs: { value: 0 }, liveAhead: { value: 0 },
}
vm.createContext(context)
vm.runInContext(readComputed('stats') + '\n' + readComputed('nextPreview') + '\nthis.result = { stats, nextPreview }', context)
assert.equal(context.result.stats.value.chars, 5)
assert.equal(context.result.nextPreview.value, 'c😀')
// A mistake on screen standing for one source character: the preview resumes
// after it rather than repeating it ("gox|fox").
context.liveAhead.value = 1
assert.equal(context.result.nextPreview.value, '😀')
context.liveAhead.value = 0
context.typedChars.value = 5
assert.equal(context.result.stats.value.progress, 100)
assert.ok(source.includes('const cleanHidden = ref(true)'))
assert.ok(source.includes('watch([text, cleanHidden]'))
assert.ok((source.match(/cleanHidden: cleanHidden.value/g) || []).length >= 4)
assert.ok(source.includes('清理后没有可输入的文本'))
assert.ok(source.includes('inspection.lines.join'))
console.log('UI data contract: 9 passed, 0 failed')
