const Bundle = require('bare-bundle')
const traverse = require('bare-module-traverse')
const Semaphore = require('./lib/semaphore')
const preset = require('./lib/preset')

const typeAttributes = {
  [traverse.constants.SCRIPT]: 'script',
  [traverse.constants.MODULE]: 'module',
  [traverse.constants.JSON]: 'json',
  [traverse.constants.BUNDLE]: 'bundle',
  [traverse.constants.ADDON]: 'addon',
  [traverse.constants.BINARY]: 'binary',
  [traverse.constants.TEXT]: 'text'
}

module.exports = async function pack(
  entry,
  opts,
  readModule,
  listPrefix,
  resolveModule,
  writeFile
) {
  if (typeof opts === 'function') {
    writeFile = resolveModule
    resolveModule = listPrefix
    listPrefix = readModule
    readModule = opts
    opts = {}
  }

  // Resolution reads the same manifests repeatedly.
  readModule = memoize(readModule)

  if (!listPrefix) listPrefix = defaultListPrefix(readModule)
  if (!resolveModule) resolveModule = defaultResolveModule
  if (!writeFile) writeFile = defaultWriteFile

  opts = withPreset(opts)

  let {
    concurrency = 0,
    base = null,
    offload = false,
    builtinProtocol = 'builtin:',
    linkedProtocol = 'linked:',
    deferredProtocol = 'deferred:'
  } = opts

  // The entry and the base are resolved like every module is, so that they are
  // where the modules they lead to say they are.
  entry = await resolveModule(entry)

  if (base !== null) base = await resolveModule(directory(new URL(base)))

  const offloadAddons = offload === true || (offload && offload.addons === true)
  const offloadAssets = offload === true || (offload && offload.assets === true)

  const semaphore = concurrency > 0 ? new Semaphore(concurrency) : null

  let bundle = new Bundle()

  const addons = new Set()
  const assets = new Set()
  const dependencies = new Map()
  const deferred = []

  await collect(
    traverse.module(entry, await readModule(entry), null, { addons, assets }, new Set(), opts)
  )

  while (deferred.length > 0) {
    await Promise.all(deferred.splice(0).map(collect))
  }

  // A module reached through a symlink can be outside of the base, which the
  // bundle would otherwise have to climb out of.
  if (base !== null) {
    base = root(
      Array.from(dependencies.values(), ({ url }) => url),
      base
    )
  }

  const rewrites = new Map()

  await Promise.all(Array.from(dependencies.values(), process))

  const main = traverse.alias(entry, opts)

  for (const { url, source, imports, type } of dependencies.values()) {
    if (shouldOffload(url.href)) continue

    // A file that is also an asset may have been reached as an asset first, in
    // which case its type follows its extension rather than how it is imported.
    // Leave it out and let the loader infer it.
    bundle.write(url.href, source, {
      main: url.href === main.href,
      imports,
      type: assets.has(url.href) ? null : typeAttributes[type] || null
    })
  }

  bundle.addons = [...addons]
  bundle.assets = [...assets]

  if (base !== null) bundle = bundle.unmount(base)

  if (rewrites.size > 0) {
    const resolutions = {}

    for (const [key, value] of Object.entries(bundle.resolutions)) {
      resolutions[key] = rewriteImportsMap(value, rewrites)
    }

    bundle.resolutions = resolutions

    bundle.addons = bundle.addons.map((href) => rewrites.get(href) || href)
    bundle.assets = bundle.assets.map((href) => rewrites.get(href) || href)
  }

  return bundle

  function shouldOffload(href) {
    if (href.startsWith(builtinProtocol)) return false
    if (href.startsWith(linkedProtocol)) return false
    if (href.startsWith(deferredProtocol)) return false

    return (offloadAddons && addons.has(href)) || (offloadAssets && assets.has(href))
  }

  function postUnmountPath(url) {
    if (
      base === null ||
      url.protocol !== base.protocol ||
      url.host !== base.host ||
      url.port !== base.port
    ) {
      return url.href
    }

    let basePath = base.pathname

    if (!basePath.endsWith('/')) basePath += '/'

    if (!url.pathname.startsWith(basePath)) return url.href

    return '/' + url.pathname.slice(basePath.length)
  }

  async function process({ url, source }) {
    if (!shouldOffload(url.href)) return

    if (semaphore !== null) await semaphore.wait()

    const target = await writeFile(url, source)

    let key = postUnmountPath(url)
    let value = null

    if (target) value = String(target)
    else if (base !== null) value = '/..' + key

    if (value !== null) {
      rewrites.set(key, value)

      for (;;) {
        key = key.substring(0, key.lastIndexOf('/'))

        if (isTerminator(key)) break

        value = value.substring(0, value.lastIndexOf('/'))

        if (isTerminator(value)) break

        rewrites.set(key, value)
      }
    }

    if (semaphore !== null) semaphore.signal()
  }

  async function collect(generator) {
    if (semaphore !== null) await semaphore.wait()

    const queue = []

    let next = generator.next()

    while (next.done !== true) {
      const value = next.value

      if (value.module) {
        next = generator.next(await readModule(value.module))
      } else if (value.probe) {
        next = generator.next()
      } else if (value.resolution) {
        next = generator.next(await resolveModule(value.resolution))
      } else if (value.prefix) {
        const result = []

        for await (const url of listPrefix(value.prefix)) {
          result.push(url)
        }

        next = generator.next(result)
      } else if (value.links) {
        if (semaphore !== null) semaphore.signal()

        await Promise.all(value.links.map(collect))

        if (semaphore !== null) await semaphore.wait()

        next = generator.next()
      } else if (value.children) {
        if (value.deferred) deferred.push(value.children)
        else queue.push(value.children)

        next = generator.next()
      } else {
        const { href } = value.dependency.url

        // A graph is walked again for each addon context it is imported under,
        // and the bundle keeps the first walk.
        if (!dependencies.has(href)) dependencies.set(href, value.dependency)

        next = generator.next()
      }
    }

    if (semaphore !== null) semaphore.signal()

    await Promise.all(queue.map(collect))
  }
}

function memoize(readModule) {
  const reads = new Map()

  return function read(url) {
    let read = reads.get(url.href)

    if (read === undefined) {
      read = Promise.resolve(readModule(url))
      reads.set(url.href, read)
    }

    return read
  }
}

function withPreset(opts = {}) {
  if (opts.preset) {
    if (opts.preset in preset === false) {
      throw new Error(`Unknown preset '${opts.preset}'`)
    }

    opts = Object.assign({}, opts, preset[opts.preset])
  }

  return opts
}

function defaultListPrefix(readModule) {
  return async function* listPrefix(prefix) {
    if ((await readModule(prefix)) !== null) {
      yield prefix
    }
  }
}

function defaultResolveModule(url) {
  return url
}

function defaultWriteFile() {
  return null
}

function isTerminator(input) {
  return input === '' || input.endsWith('/') || input.endsWith(':')
}

function rewriteImportsMap(imports, rewrites) {
  if (rewrites.size === 0 || typeof imports !== 'object' || imports === null) return null

  return transformImportsMap(imports, (value) => rewrites.get(value) || value)
}

function transformImportsMap(value, fn) {
  const imports = {}

  for (const entry of Object.entries(value)) {
    const condition = entry[0]

    imports[condition] = transformImportsMapEntry(entry[1], fn)
  }

  return imports
}

function transformImportsMapEntry(value, fn) {
  if (typeof value === 'string') return fn(value)

  return transformImportsMap(value, fn)
}

module.exports.root = root

// The deepest directory that holds `base`, if given, and every file URL among
// `urls`.
function root(urls, base = null) {
  let prefix = base === null ? null : base.href

  for (const url of urls) {
    const href = typeof url === 'string' ? url : url.href

    if (!href.startsWith('file:')) continue

    if (prefix === null) {
      prefix = href.slice(0, href.lastIndexOf('/') + 1)

      continue
    }

    while (!href.startsWith(prefix)) {
      prefix = prefix.slice(0, prefix.lastIndexOf('/', prefix.length - 2) + 1)
    }
  }

  return prefix === null ? null : new URL(prefix)
}

function directory(url) {
  if (!url.pathname.endsWith('/')) url.pathname += '/'

  return url
}
