// SPDX-License-Identifier: AGPL-3.0-only
// Check VitePress output, including fragments that the Markdown link check skips.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '.vitepress/dist')
const html = path => readFileSync(join(root, path), 'utf8')
const base = html('index.html').match(/href="([^"]*\/)assets\/[^"]+\.css"/)?.[1]
if (!base?.startsWith('/')) throw new Error('Cannot determine the documentation base path.')
const home = new URL(base, 'https://docs.invalid/')
const files = readdirSync(root, { recursive: true }).map(p => p.replaceAll('\\', '/'))
const ids = new Map()
const errors = new Set()
let checked = 0

for (const page of files.filter(name => name.endsWith('.html') && name !== '404.html')) {
  const other = page.startsWith('zh/') ? page.slice(3) : 'zh/' + page
  if (!existsSync(join(root, other))) errors.add(page + ' has no translation at ' + other)
  const content = html(page)
  if (content.match(/<h1\b/g)?.length !== 1) errors.add(page + ' needs one primary heading')
  ids.set(page, new Set(Array.from(content.matchAll(/\sid="([^"]+)"/g), m => m[1])))
}

for (const page of ids.keys()) {
  const from = new URL(page, home)
  for (const [, href] of html(page).matchAll(/<(?:a|img|link|script)\b[^>]*?\s(?:href|src)="([^"]+)"/g)) {
    const target = new URL(href, from)
    if (target.origin !== home.origin) continue
    const path = decodeURIComponent(target.pathname.slice(base.length)).replace(/(^|\/)$/, '$1index.html')
    const fragment = decodeURIComponent(target.hash.slice(1))
    if (!target.pathname.startsWith(base) || !existsSync(join(root, path))) {
      errors.add(page + ' links to missing file ' + href)
    } else if (fragment && ids.has(path) && !ids.get(path).has(fragment)) {
      errors.add(page + ' links to missing heading ' + href)
    }
    checked++
  }
}

for (const page of files) {
  if (page.startsWith('internal/')) errors.add('Internal page in public output: ' + page)
}
if (errors.size) throw new Error([...errors].join('\n'))
console.log(`Checked ${ids.size} localized pages and ${checked} local links and resources.`)
