// 只取本机配置中的 HTTPS 主机名，不转发 API 路径、参数、凭据或面板口令。
import dns from "node:dns"
import https from "node:https"
import { BlockList, isIPv4 } from "node:net"

export function faviconHost(provider) {
  for (const value of [provider.website, provider.chat, provider.responses, provider.anthropic]) {
    if (typeof value !== "string") continue
    const url = URL.parse(value)
    if (!url || url.protocol !== "https:" || url.username || url.password || url.port) continue
    const host = url.hostname
    if (!/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/.test(host) || /\.(localhost|local|internal|lan|home|arpa|onion|invalid|test)$/.test(host)) continue
    return host
  }
  return null
}

// 在连接使用的 lookup 内检查实际地址，不让检查后再解析一次；仅使用公网 IPv4。
const blocked = new BlockList()
for (const [ip, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
]) blocked.addSubnet(ip, bits)

function lookup(host, options, done) {
  dns.lookup(host, 4, (error, address) => {
    if (error) return done(error)
    if (!isIPv4(address) || blocked.check(address)) return done(new Error("非公网地址"))
    done(null, address, 4)
  })
}

const MAX_BYTES = 256 * 1024
async function readSite(hostname, path, signal) {
  const res = await new Promise((resolve, reject) => {
    https.get({ hostname, path, signal, family: 4, agent: false, lookup }, resolve).on("error", reject)
  })
  // 不跟随重定向；分块响应同样限长。
  if (res.statusCode !== 200 || Number(res.headers["content-length"]) > MAX_BYTES) {
    res.destroy()
    return null
  }
  const chunks = []
  let size = 0
  for await (const chunk of res) {
    size += chunk.length
    if (size > MAX_BYTES) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// 按文件头而非站点声明的 MIME 识别位图，不向页面传递远端 HTML 或 SVG。
function imageUrl(bytes) {
  if (!bytes || bytes.length < 12) return null
  const head = bytes.toString("hex", 0, 12)
  let mime
  if (head.startsWith("89504e470d0a1a0a")) mime = "png"
  else if (head.startsWith("00000100") && bytes.readUInt16LE(4)) mime = "x-icon"
  else if (head.startsWith("ffd8ff")) mime = "jpeg"
  else if (head.startsWith("474946383761") || head.startsWith("474946383961")) mime = "gif"
  else if (head.startsWith("52494646") && head.endsWith("57454250")) mime = "webp"
  else return null
  return `data:image/${mime};base64,${bytes.toString("base64")}`
}

async function download(host) {
  const signal = AbortSignal.timeout(4500)
  const icon = imageUrl(await readSite(host, "/favicon.ico", signal))
  if (icon) return icon
  const home = await readSite(host, "/", signal)
  if (!home) return null
  const origin = `https://${host}`
  for (const [tag] of home.toString().matchAll(/<link\b[^<>]{1,2048}>/gi)) {
    if (!/\srel\s*=\s*["']?(?:shortcut\s+)?(?:apple-touch-)?icon(?=["'\s/>])/i.test(tag)) continue
    const href = tag.match(/\shref\s*=\s*["']?([^"'\s>]+)/i)?.[1]
    if (!href) continue
    const url = URL.parse(href, origin)
    if (url?.origin !== origin || url.username || url.password || url.pathname.startsWith("//")) continue
    if (url.pathname === "/favicon.ico" || url.pathname === "/" || /\.svg$/i.test(url.pathname)) continue
    return imageUrl(await readSite(host, url.pathname, signal))
  }
  return null
}

// 同站点共用一次下载。列表刷新直接读已完成的结果，未尝试与短期失败分别用 undefined、null。
const cache = new Map()
export function cachedFavicon(host) {
  const entry = cache.get(host)
  if (entry && entry.expires > Date.now()) return entry.iconUrl
}

export function fetchFavicon(host) {
  const entry = cache.get(host)
  if (entry && entry.expires > Date.now()) return entry.promise
  cache.delete(host)
  if (cache.size >= 128) cache.delete(cache.keys().next().value)
  const next = { expires: Infinity }
  next.promise = download(host).catch(() => null).then((iconUrl) => {
    next.iconUrl = iconUrl
    next.expires = Date.now() + (iconUrl ? 24 * 60 : 10) * 60_000
    return iconUrl
  })
  cache.set(host, next)
  return next.promise
}
