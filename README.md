# bare-pack

Bundle packing for Bare. It traverses a module graph and constructs a <https://github.com/holepunchto/bare-bundle> bundle with all statically resolvable import specifiers preresolved and embeds addon and asset imports. Built on <https://github.com/holepunchto/bare-module-traverse>, it relies on modules being read and prefixes being listed by callbacks, making it independent of the underlying module storage.

A [CLI](#cli) is also included and provides out-of-the box support for constructing bundles for use with <https://github.com/holepunchto/bare> on both desktop and mobile.

```
npm i [-g] bare-pack
```

## Usage

```js
const pack = require('bare-pack')

async function readModule(url) {
  // Read `url` if it exists, otherwise `null`
}

async function* listPrefix(url) {
  // Yield URLs that have `url` as a prefix. The list may be empty.
}

const bundle = await pack(new URL('file:///directory/file.js'), readModule, listPrefix)
```

## API

See the [`bare-pack` reference](https://docs.pears.com/reference/bare/modules/bare-pack).

## Aliases

To bundle source files with extensions that aren't natively recognized, use the `aliases` option from <https://github.com/holepunchto/bare-module-traverse> to map them to a supported extension. The aliased extension is used for module type detection, so `readModule` must return source compatible with that type. Aliased modules are stored in the bundle with the aliased extension, and resolutions to them are rewritten to match, so the example below stores `file:///foo.js` and `file:///bar.js`.

```js
function readModule(url) {
  if (url.href === 'file:///foo.ts') {
    return "const bar = require('./bar.ts')"
  }

  if (url.href === 'file:///bar.ts') {
    return 'module.exports = 42'
  }

  return null
}

const bundle = await pack(new URL('file:///foo.ts'), { aliases: { '.ts': '.js' } }, readModule)
```

## Offloading

To keep addons and assets out of the bundle, set `offload` to `true` (or `{ addons: true }` / `{ assets: true }` for a single kind) and provide a `writeFile` callback. Each offloaded file is passed to `writeFile` instead of being embedded. Offloaded files stay declared in `bundle.addons` and `bundle.assets` under their rewritten resolution, so the lists remain complete and loaders can tell which addons and assets the bundle needs.

`writeFile` receives the file's `URL` and source. If it returns a string, that string replaces the file's resolution in the bundle's imports map. Otherwise, when `base` is set, the resolution defaults to `'/../' + <path-relative-to-base>`, which resolves to a sibling of the bundle.

```js
function writeFile(url, source) {
  // Persist `source` for `url`, e.g. to disk next to the bundle.
}

const bundle = await pack(
  new URL('file:///app/foo.js'),
  { offload: true, base: new URL('file:///app/') },
  readModule,
  null,
  null,
  writeFile
)
```

URLs with the `builtin:`, `linked:`, or `deferred:` protocol are never offloaded.

## Symlinks

Modules are resolved from the `URL`s they are read at, so a package installed through a symlink, as pnpm does, has its dependencies looked up next to the link rather than where the package actually lives. To follow symlinks like the module systems of Bare and Node do, provide a `resolveModule` callback after `writeFile` that maps each resolved `URL` to its real path. The entry and `base` are passed through it as well. A module that then lies outside of `base` widens it to the deepest directory that holds them all, so that no key of the bundle climbs out of it. `pack.root(urls[, base])` finds that directory for any set of `URL`s, such as the keys of a bundle packed without a `base`.

## CLI

#### `bare-pack [flags] <entry>`

Bundle the module graph rooted at `<entry>`. If `--out` is provided, the bundle will be written to the specified file. Otherwise, the bundle will be written to `stdout`.

Flags include:

```console
--version|-v
--base <path>
--out|-o <path>
--builtins <path>
--imports <path>
--defer <specifier>
--linked
--offload
--offload-addons
--offload-assets
--format|-f
--encoding|-e
--host <host>
--help|-h
```

##### Host

By default, the bundle will be created for the host platform and architecture. To instead create a bundle for a different system, pass the `--host` flags.

```console
bare-pack --host <platform>[-<arch>[-<environment>]] index.js
```

The `--host` flag may be specified multiple times to create a combined bundle for multiple systems.

> [!TIP]
> Most often you'll use one of the possible values of [`Bare.Addon.host`](https://github.com/holepunchto/bare#addonhost). Omitting the architecture and environment is also valid; `--host ios` will create a bundle for iOS with no architecture specific code, for example, whereas `--host ios-arm64-simulator` will create a bundle specifically for iOS ARM64 simulators.

##### WebAssembly

WebAssembly prebuilds, found at `prebuilds/wasi-wasm32/<name>.wasm`, are only bundled when `wasi-wasm32` is one of the hosts. Unlike Bare, `bare-pack` doesn't fall back to them on its own, and the same applies to the `hosts` option and presets. Only the first matching host is bundled for each addon, so list `wasi-wasm32` after the native host to fall back to WebAssembly prebuilds where no native prebuild exists:

```console
bare-pack --host darwin-arm64 --host wasi-wasm32 index.js
```

Imports with the `host: 'wasi-wasm32'` attribute always resolve to WebAssembly prebuilds, whatever the hosts are:

```js
const jpeg = require('bare-jpeg', { with: { host: 'wasi-wasm32', wasi: './wasi.js' } })
```

##### Linking

If your runtime environment dynamically links native addons ahead of time using <https://github.com/holepunchto/bare-link>, pass the `--linked` flag to ensure that addons resolve to `linked:` specifiers instead of `file:` prebuilds. This will mostly always be necessary when targeting mobile as both iOS and Android require native code to be linked ahead of time rather than loaded at runtime from disk.

```console
bare-pack --linked index.js
```

`index.js`

```js
const addon = require.addon()
```

`package.json`

```json
{
  "name": "addon",
  "version": "1.0.0",
  "addon": true
}
```

`require.addon()` will then resolve to `linked:addon.1.0.0.framework/addon.1.0.0` on macOS and iOS, `linked:libaddon.1.0.0.so` on Linux and Android, and `linked:addon-1.0.0.dll` on Windows.

See [`example/addon`](example/addon) for the full example.

##### Builtins

If your runtime environment includes builtin modules or statically embeds native addons, pass the `--builtins` flag and point it at a module exporting the list of builtins.

```console
bare-pack --builtins builtins.json index.js
```

`index.js`

```js
const addon = require('addon')
```

`package.json`

```json
{
  "name": "builtin",
  "version": "1.0.0",
  "dependencies": {
    "addon": "file:../addon"
  }
}
```

To treat both the `addon` JavaScript module and native addon as being provided by the runtime environment, do:

`builtins.json`

```json
["addon"]
```

To instead bundle the `addon` JavaScript module and only treat the native addon as being provided by the runtime environment, do:

`builtins.json`

```json
[{ "addon": "addon" }]
```

See [`example/builtin`](example/builtin) for the full example.

##### Offloading

To keep addons and assets out of the bundle and write them to disk alongside `--out` instead, pass `--offload` (or `--offload-addons` / `--offload-assets` for a single kind). `--out` is required.

```console
bare-pack --offload --out ./dist/index.bundle index.js
```

Each offloaded file is written at the directory of `--out`, mirroring its path relative to `--base`. The bundle's resolution for the file becomes `/../<path-relative-to-base>`, so when the bundle is later mounted (e.g. at `./dist/index.bundle/`) the resolution points to the file's location next to the bundle. If `--out` happens to be inside `--base`, the file is not rewritten on disk.

##### Format

The bundle format to use will be inferred from the `--out` flag if specified and can also be set directly using the `--format` and `--encoding` flags.

```console
bare-pack --format <bundle.cjs|bundle.mjs|bundle.json|bundle> --encoding <utf8|base64|ascii|hex|utf16le> index.js
```

| Format        | Extension(s)                | Description                       |
| ------------- | --------------------------- | --------------------------------- |
| `bundle.cjs`  | `.bundle.js`, `.bundle.cjs` | CommonJS wrapper for a `.bundle`  |
| `bundle.mjs`  | `.bundle.mjs`               | ES module wrapper for a `.bundle` |
| `bundle.json` | `.bundle.json`              | JSON wrapper for a `.bundle`      |
| `bundle`      | `.bundle`, `.*`             | Raw `.bundle`                     |

The default encoding is `utf8` for all text formats. Use `base64` or `hex` if combining a text format with native addons or binary assets.

## License

Apache-2.0
