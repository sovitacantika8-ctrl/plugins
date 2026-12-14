/*
╭──────────────────────────────────────────────╮
│       AKAISHI KUROE — TTNOTIF                │
│       Per-Chat • Photo/Video • Clean Caption │
╰──────────────────────────────────────────────╯
*/

import fs from 'fs'
import path from 'path'
import axios from 'axios'

const CONFIG_FILE = './database/ttnotif-config.json'
const SEEN_FILE = './database/ttnotif-seen.json'
const CHECK_INTERVAL = 5 * 60 * 1000

const RSS_SERVERS = [
  'https://rsshub.rssforever.com',
  'https://rsshub.cmyr.dev',
  'https://rsshub.liumingye.cn'
]

const API_URLS = [
  url => `https://sovita-tt.vercel.app/api/tiktok?url=${encodeURIComponent(url)}`,
  url => `https://api.kyzzz.xyz/api/download/tiktok?action=true&url=${encodeURIComponent(url)}&apikey=kyzz94906863215943`,
  url => `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`
]

const DEFAULT_CONFIG = {
  chats: {}
}

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
}

function readJSON(file, fallback) {
  try {
    ensureDir(file)
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, JSON.stringify(fallback, null, 2))
      return structuredClone(fallback)
    }
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return structuredClone(fallback)
  }
}

function writeJSON(file, data) {
  ensureDir(file)
  fs.writeFileSync(file, JSON.stringify(data, null, 2))
}

function getConfig() {
  const data = readJSON(CONFIG_FILE, DEFAULT_CONFIG)
  if (!data.chats) data.chats = {}
  return data
}

function getSeen() {
  return readJSON(SEEN_FILE, {})
}

function cleanCaption(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/\r/g, '')
    .trim()
}

function extractPostURL(item) {
  const candidates = [
    item?.url,
    item?.link,
    item?.guid,
    item?.id
  ]

  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const match = candidate.match(
      /https?:\/\/(?:www\.|m\.|vt\.)?tiktok\.com\/[^\s"'<>]+/i
    )
    if (match) return match[0].replace(/[&<>"]+$/, '')
  }

  return ''
}

function isAudioURL(url = '') {
  return /music\.tiktokcdn|mime_type=audio|audio_mp4|audio_mpeg/i.test(url)
}

function isImageURL(url = '') {
  return /\.(jpe?g|png|webp|gif)(?:[?#]|$)/i.test(url) ||
    /photomode-image|image\.tiktokcdn/i.test(url)
}

function normalizeAPI(raw) {
  if (!raw || typeof raw !== 'object') return null

  // API bisa membungkus hasil di data/result/aweme_detail.
  let data = raw
  for (let i = 0; i < 3; i++) {
    const nested =
      data?.data && typeof data.data === 'object' ? data.data :
      data?.result && typeof data.result === 'object' ? data.result :
      data?.aweme_detail && typeof data.aweme_detail === 'object' ? data.aweme_detail :
      null

    if (!nested) break
    data = { ...data, ...nested }
  }

  const title = cleanCaption(
    data.title ||
    data.desc ||
    data.caption ||
    data.description ||
    data.aweme_detail?.desc ||
    ''
  )

  let images = data.images || data.image_urls || data.imageUrls || []
  if (!Array.isArray(images)) images = []

  images = images.map(item => {
    if (typeof item === 'string') return item
    return item?.url || item?.url_list?.[0] || item?.src || ''
  }).filter(Boolean)

  const rawType = String(
    data.type || data.post_type || data.media_type || ''
  ).toLowerCase()

  const cover = data.cover || data.origin_cover || data.thumbnail || ''

  // Photo Mode dideteksi dari data foto, tipe, atau cover photomode.
  const photoMode =
    images.length > 0 ||
    /photo|image|slide|picture/i.test(rawType) ||
    /photomode/i.test(cover)

  const videoCandidates = [
    data.videoHD,
    data.video_hd,
    data.video,
    data.play,
    data.play_url,
    data.videoSD,
    data.video_sd,
    data.download_url,
    data.wmplay
  ]

  let video = ''
  for (const candidate of videoCandidates) {
    const url = typeof candidate === 'string'
      ? candidate
      : candidate?.url || candidate?.play_addr?.url_list?.[0] || ''

    if (!url || isAudioURL(url)) continue

    // Jangan anggap URL gambar sebagai video.
    if (isImageURL(url)) continue

    video = url
    break
  }

  // Jangan pernah menggunakan cover sebagai video.
  if (photoMode && images.length) {
    return {
      type: 'photo',
      title,
      images: [...new Set(images)],
      video: ''
    }
  }

  if (video) {
    return {
      type: 'video',
      title,
      video,
      images: []
    }
  }

  // API tidak memberi media yang valid.
  return null
}

async function getAPIResult(postURL) {
  for (const makeURL of API_URLS) {
    try {
      const response = await axios.get(makeURL(postURL), {
        timeout: 35000,
        headers: {
          'user-agent': 'Mozilla/5.0',
          accept: 'application/json'
        }
      })

      const media = normalizeAPI(response.data)
      if (media && (media.video || media.images.length)) return media
    } catch (error) {
      console.error('[TTNOTIF] API error:', error.message)
    }
  }

  return null
}

async function getBuffer(url) {
  const response = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 60000,
    maxRedirects: 5,
    headers: {
      'user-agent': 'Mozilla/5.0'
    }
  })

  return Buffer.from(response.data)
}

async function sendPost(conn, chat, postURL, username) {
  const media = await getAPIResult(postURL)

  if (!media) {
    console.error('[TTNOTIF] Tidak ada media valid:', postURL)
    return false
  }

  // Gunakan caption asli API saja. Jangan menambahkan URL/sumber.
  const caption = media.title || ''

  if (media.type === 'photo' && media.images.length) {
    let sent = 0

    for (let i = 0; i < media.images.length; i++) {
      try {
        const buffer = await getBuffer(media.images[i])

        await conn.sendMessage(chat, {
          image: buffer,
          ...(i === 0 && caption ? { caption } : {})
        })

        sent++
      } catch (error) {
        console.error('[TTNOTIF] Gagal kirim foto:', error.message)
      }
    }

    return sent > 0
  }

  if (media.type === 'video' && media.video) {
    try {
      const buffer = await getBuffer(media.video)

      await conn.sendMessage(chat, {
        video: buffer,
        mimetype: 'video/mp4',
        ...(caption ? { caption } : {})
      })

      return true
    } catch (error) {
      console.error('[TTNOTIF] Gagal kirim video:', error.message)
      return false
    }
  }

  return false
}

async function getRSS(username) {
  const cleanUser = username.replace(/^@/, '').trim()

  for (const server of RSS_SERVERS) {
    try {
      const url = `${server}/tiktok/user/${encodeURIComponent(cleanUser)}`
      const response = await axios.get(url, {
        timeout: 20000,
        headers: { 'user-agent': 'Mozilla/5.0' }
      })

      const xml = typeof response.data === 'string'
        ? response.data
        : JSON.stringify(response.data)

      const items = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || []
      const posts = []

      for (const item of items) {
        const link =
          item.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] ||
          item.match(/<guid[^>]*>([\s\S]*?)<\/guid>/i)?.[1] ||
          ''

        const decoded = link
          .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
          .replace(/&amp;/g, '&')
          .trim()

        const postURL = extractPostURL({ url: decoded })
        if (postURL) posts.push(postURL)
      }

      if (posts.length) return [...new Set(posts)]
    } catch (error) {
      console.error('[TTNOTIF] RSS error:', error.message)
    }
  }

  return []
}

async function checkUpdates(conn) {
  if (!conn) return

  const config = getConfig()
  const seen = getSeen()

  for (const [chat, settings] of Object.entries(config.chats)) {
    if (!settings?.enabled || !Array.isArray(settings.users)) continue

    for (const username of settings.users) {
      try {
        const posts = await getRSS(username)
        const key = username.toLowerCase()
        if (!seen[key]) seen[key] = []

        // RSS terbaru biasanya berada di urutan pertama.
        for (const postURL of posts.slice(0, 5).reverse()) {
          if (seen[key].includes(postURL)) continue

          const success = await sendPost(conn, chat, postURL, username)

          // Tandai hanya setelah berhasil dikirim.
          if (success) {
            seen[key].push(postURL)
            seen[key] = seen[key].slice(-100)
            writeJSON(SEEN_FILE, seen)
          }
        }
      } catch (error) {
        console.error('[TTNOTIF] Check error:', error.message)
      }
    }
  }
}

let timerStarted = false

const handler = async (m, { conn, text }) => {
  const chat = m.chat
  const args = (text || '').trim().split(/\s+/).filter(Boolean)
  const action = (args.shift() || 'help').toLowerCase()
  const config = getConfig()

  if (!config.chats[chat]) {
    config.chats[chat] = { enabled: false, users: [] }
  }

  const settings = config.chats[chat]

  if (!timerStarted) {
    timerStarted = true
    setInterval(() => {
      const activeConn = global.conn || conn
      checkUpdates(activeConn).catch(console.error)
    }, CHECK_INTERVAL)
  }

  if (action === 'add') {
    const username = (args[0] || '').replace(/^@/, '').trim()
    if (!username) return m.reply('Contoh: .ttnotif add update_anime')

    if (!settings.users.includes(username)) settings.users.push(username)
    writeJSON(CONFIG_FILE, config)
    return m.reply(`✅ @${username} ditambahkan ke daftar chat ini.`)
  }

  if (action === 'del' || action === 'remove') {
    const username = (args[0] || '').replace(/^@/, '').trim()
    if (!username) return m.reply('Contoh: .ttnotif del update_anime')

    settings.users = settings.users.filter(
      user => user.toLowerCase() !== username.toLowerCase()
    )
    writeJSON(CONFIG_FILE, config)
    return m.reply(`✅ @${username} dihapus dari daftar chat ini.`)
  }

  if (action === 'list') {
    const users = settings.users.length
      ? settings.users.map((user, i) => `${i + 1}. @${user}`).join('\n')
      : 'Belum ada akun TikTok.'

    return m.reply(
      `📋 *TTNOTIF — Daftar Chat Ini*\n\n${users}\n\nStatus: ${settings.enabled ? 'ON' : 'OFF'}`
    )
  }

  if (action === 'on') {
    settings.enabled = true
    writeJSON(CONFIG_FILE, config)
    return m.reply('✅ TTNOTIF aktif hanya untuk chat ini.')
  }

  if (action === 'off') {
    settings.enabled = false
    writeJSON(CONFIG_FILE, config)
    return m.reply('⏸️ TTNOTIF dinonaktifkan untuk chat ini.')
  }

  if (action === 'status') {
    return m.reply(
      `📡 *TTNOTIF STATUS*\n\nStatus: ${settings.enabled ? 'ON' : 'OFF'}\nAkun: ${settings.users.length}\nChat terpisah: aktif`
    )
  }

  if (action === 'test') {
    const username = (args[0] || settings.users[0] || '').replace(/^@/, '')
    if (!username) {
      return m.reply('Contoh: .ttnotif test update_anime')
    }

    await m.reply(`🔎 Mengambil update terbaru @${username}...`)

    const posts = await getRSS(username)
    if (!posts.length) {
      return m.reply('❌ RSS tidak menemukan postingan. Coba lagi nanti atau periksa username.')
    }

    const success = await sendPost(conn, chat, posts[0], username)
    return m.reply(
      success
        ? '✅ Tes terkirim. Caption memakai title API; foto diprioritaskan jika images tersedia.'
        : '❌ Gagal mengirim media. Periksa log bot untuk melihat error API atau unduhan.'
    )
  }

  return m.reply(
    `╭─「 *AKAISHI KUROE — TTNOTIF* 」\n` +
    `│ .ttnotif add username\n` +
    `│ .ttnotif del username\n` +
    `│ .ttnotif list\n` +
    `│ .ttnotif on\n` +
    `│ .ttnotif off\n` +
    `│ .ttnotif status\n` +
    `│ .ttnotif test username\n` +
    `╰────────────────────`
  )
}

handler.help = ['ttnotif']
handler.tags = ['tools']
handler.command = /^ttnotif$/i

export default handler