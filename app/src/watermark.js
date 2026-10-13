// Author mark in the title bar. The text is stored base64-encoded so it does
// not show up in a plain-text search of the bundle, and it restores itself if
// it is removed, hidden, moved off screen or edited. This deters casual reuse;
// it cannot stop someone who unpacks the app and deletes this module.

const ENCODED = 'wqkgei1mZGcgwrcg6Ieq5Yqo5omT5a2X5Zmo'
const CHECK_MS = 1500

const decode = () => new TextDecoder().decode(Uint8Array.from(atob(ENCODED), (c) => c.charCodeAt(0)))
const markId = () => '_wm_' + ENCODED.length.toString(36)

// Fixed in the title bar centre, dim, never takes clicks. Every property that
// could hide it is pinned with !important so stylesheet rules cannot win.
const STYLE = [
  'all:initial', 'position:fixed!important', 'top:0!important', 'left:50%!important',
  'transform:translateX(-50%)!important', 'z-index:2147483647!important',
  'display:block!important', 'visibility:visible!important', 'opacity:1!important',
  'height:26px!important', 'line-height:26px!important', 'padding:0 8px!important',
  'font:11px/26px "Microsoft YaHei UI","Segoe UI",sans-serif!important',
  'letter-spacing:1px!important', 'color:#5f7a73!important', 'white-space:nowrap!important',
  'pointer-events:none!important', 'user-select:none!important', '-webkit-app-region:drag',
].join(';')

function place() {
  let el = document.getElementById(markId())
  if (!el) {
    el = document.createElement('div')
    el.id = markId()
    el.setAttribute('aria-hidden', 'true')
  }
  if (el.parentNode !== document.body) document.body.appendChild(el)
  el.textContent = decode()
  el.setAttribute('style', STYLE)
}

function tampered(el) {
  if (!el || el.parentNode !== document.body || el.textContent !== decode()) return true
  if (el.getAttribute('style') !== STYLE) return true
  const cs = getComputedStyle(el)
  if (cs.display === 'none' || cs.visibility !== 'visible' || parseFloat(cs.opacity) < 0.9) return true
  if (parseFloat(cs.fontSize) < 10 || cs.color === cs.backgroundColor) return true
  const r = el.getBoundingClientRect()
  return r.width < 20 || r.height < 10 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth
}

function guard() {
  try {
    const el = document.getElementById(markId())
    if (tampered(el)) {
      if (el) el.remove()
      place()
    }
  } catch { /* never let the mark break the app */ }
}

export function installWatermark() {
  place()
  // The UI re-renders constantly while typing; coalesce bursts of mutations
  // into one check per frame instead of one per mutation.
  let pending = false
  const schedule = () => {
    if (pending) return
    pending = true
    requestAnimationFrame(() => { pending = false; guard() })
  }
  try {
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true })
  } catch { /* the interval below still guards */ }
  setInterval(guard, CHECK_MS)
}
