// AGH community plugin: 内容工作台（creator workbench）.
//
// Upstream was a host-native plugin: a Desktop web workbench (React client
// bundle, right-sidebar panel, settings card), a host RPC service, host jobs,
// attachments and a settings namespace, plus the model-facing oil_* tools.
// A community plugin can express tools, skills and filesystem work only, so
// this package keeps the agent-facing surface and rebuilds it on the local
// disk:
//
//   oil_creator_guide        workflow + live capability status
//   oil_list_content         list episodes with derived stage
//   oil_script_rules         read / write script rules (persona)
//   oil_creator_setup        inspect, or preview/apply library root and platforms
//   oil_create_content       create a dated episode folder + topic.md
//   oil_update_content       overlay marks: ready, studio binding, publish status
//   oil_creator_profile      read / replace enabledPlatforms
//   oil_organize_library     preview / apply folder renames, never deletes
//   oil_wait_export          wait (asynchronously) for a stable MP4 / MOV
//   oil_generate_subtitles   start the local subtitle chain as a background job
//   oil_burn_subtitles       burn reviewed subtitles into *_subtitled.mp4
//   oil_generate_cover       start the local cover workflow as a background job
//   oil_media_job_status     read progress of a background media job
//   oil_media_job_cancel     stop an owned background media job
//   oil_open_studio          reveal the bound Screen Studio project path
//   oil_open_subtitle_preview start the subtitle preview editor and return its URL
//   oil_prepare_visual_review hands the three cover ratios to the model
//   oil_save_visual_review   store the visual review JSON + Markdown
//   oil_sync_publish         collect published data via ego-browser
//
// Media workflows run as detached child processes with their status on disk;
// no tool blocks the host event loop. Every failure returns
// { content: [{ type: 'text', text }], isError: true } with repair steps.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const PLATFORMS = ['xiaohongshu', 'douyin', 'bilibili', 'wechat']
const PLATFORM_LABEL = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B 站',
  wechat: '视频号',
}
const PUBLISH_STATUSES = ['unpublished', 'draft', 'published']
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v'])
const COVER_RATIOS = ['3:4', '4:3', '16:9']
const SKILL_CANDIDATE_DIRS = ['.claude/skills', '.codex/skills', '.agents/skills', '.grok/skills']

function str(description) {
  return { [Kind]: 'String', type: 'string', description }
}

function optionalStr(description) {
  return { [Kind]: 'String', [Optional]: 'Optional', type: 'string', description }
}

function optionalInt(description, minimum, maximum) {
  return { [Kind]: 'Integer', [Optional]: 'Optional', type: 'integer', minimum, maximum, description }
}

function optionalBool(description) {
  return { [Kind]: 'Boolean', [Optional]: 'Optional', type: 'boolean', description }
}

function optionalEnum(description, values) {
  return {
    [Kind]: 'Union',
    [Optional]: 'Optional',
    anyOf: values.map((value) => ({ [Kind]: 'Literal', const: value, type: 'string' })),
    description,
  }
}

function optionalEnumArray(description, values) {
  return {
    [Kind]: 'Array',
    [Optional]: 'Optional',
    type: 'array',
    items: { [Kind]: 'Union', anyOf: values.map((value) => ({ [Kind]: 'Literal', const: value, type: 'string' })) },
    description,
  }
}

function optionalStrArray(description) {
  return { [Kind]: 'Array', [Optional]: 'Optional', type: 'array', items: { [Kind]: 'String', type: 'string' }, description }
}

function objectSchema(properties, required = []) {  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

function ok(text) {
  return { content: [{ type: 'text', text }] }
}

function okWithImages(text, images) {
  const content = [{ type: 'text', text }]
  for (const image of images) {
    if (image && image.data) content.push({ type: 'image', data: image.data, mimeType: image.mimeType || 'image/png' })
  }
  return { content }
}

function failure(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

const READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const WRITE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const EXTERNAL_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true }

// ---------------------------------------------------------------------------
// async + background job plumbing

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

function jobsDir() {
  return path.join(dataDir(), 'jobs')
}

function jobSlug(id) {
  return String(id).replace(/[^\w.-]+/g, '_')
}

function jobStatusFile(id, field) {
  return path.join(jobsDir(), `${jobSlug(id)}.${field}.json`)
}

function jobLogFile(id, field) {
  return path.join(jobsDir(), `${jobSlug(id)}.${field}.log`)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

function commandOf(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ')
  } catch {
    return ''
  }
}

function logTail(file, limit = 3000) {
  try {
    return fs.readFileSync(file, 'utf8').slice(-limit)
  } catch {
    return ''
  }
}

function readJob(id, field) {
  const job = readJson(jobStatusFile(id, field), null)
  if (!job || typeof job !== 'object') return null
  if (job.status === 'running' && numberOrNull(job.pid) !== null && !pidAlive(job.pid)) {
    const detail = logTail(job.log).trim()
    const next = { ...job, status: 'error', error: detail === '' ? `工作进程 ${job.pid} 已退出，但没有写回结果。` : detail }
    writeJson(jobStatusFile(id, field), next)
    return next
  }
  return job
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function jobSummary(job, field) {
  const label = JOB_LABEL[field] ?? field
  const status = job?.status ?? 'idle'
  if (status === 'running') {
    const step = typeof job.step === 'number' && typeof job.steps === 'number'
      ? `（第 ${job.step + 1}/${job.steps} 步）`
      : ''
    return `${label}：运行中${step}，pid ${job.pid ?? '?'}`
  }
  if (status === 'done') return `${label}：完成。${job.output ? `产物 ${job.output}` : ''}`
  if (status === 'error') return `${label}：失败。${job.error ? String(job.error).slice(-1200) : '没有错误输出'}`
  return `${label}：没有任务记录。`
}

const JOB_LABEL = { subtitleJob: '字幕工作流', burn: '字幕烧录', coverJob: '封面生成' }
const JOB_COMMAND = { subtitleJob: ['subtitle'], burn: ['burn_subtitles.py'], coverJob: ['generate_oil_cover.py'] }

function jobOwned(job, field) {
  if (!job || job.status !== 'running' || !pidAlive(job.pid)) return false
  const command = commandOf(job.pid)
  if (command === '') return true
  const needles = JOB_COMMAND[field] ?? []
  return needles.some((needle) => command.includes(needle))
}

function startMediaJob({ id, field, python, steps, env = {}, label }) {
  const current = readJob(id, field)
  if (current && current.status === 'running' && jobOwned(current, field)) {
    return { started: false, job: current }
  }
  const dir = jobsDir()
  fs.mkdirSync(dir, { recursive: true })
  const log = jobLogFile(id, field)
  fs.closeSync(fs.openSync(log, 'a'))
  const statusFile = jobStatusFile(id, field)
  const planPath = path.join(dir, `${jobSlug(id)}.${field}.plan.json`)
  const startedAt = Date.now()
  writeJson(planPath, { id, field, label, python, steps, env, statusFile, log, startedAt })
  writeJson(statusFile, {
    status: 'running',
    label,
    startedAt,
    step: 0,
    steps: steps.length,
    output: steps[steps.length - 1]?.output,
    log,
  })
  const driver = fileURLToPath(new URL('./lib/run-media-job.mjs', import.meta.url))
  const child = spawn(process.execPath, [driver, planPath], { detached: true, stdio: 'ignore', env: process.env })
  child.unref()
  const job = readJson(statusFile, null)
  writeJson(statusFile, { ...job, pid: child.pid })
  return { started: true, job: { ...job, pid: child.pid } }
}

async function waitMediaJob(id, field, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = readJob(id, field)
    if (!job || job.status !== 'running') return job
    if (Date.now() >= deadline) return job
    await sleep(400, signal)
  }
}

function stopMediaJob(id, field) {
  const job = readJob(id, field)
  if (!job || job.status !== 'running') return { stopped: false, job }
  let killed = false
  if (jobOwned(job, field)) {
    try {
      process.kill(job.pid, 'SIGTERM')
      killed = true
    } catch {
      killed = false
    }
  }
  const next = { ...job, status: 'error', error: 'cancelled', pid: undefined }
  writeJson(jobStatusFile(id, field), next)
  return { stopped: killed, job: next }
}

// ---------------------------------------------------------------------------
// local workflow launching (faithful to the upstream oil-* CLIs)

function workDirOf(episode) {
  if (typeof episode.transcript === 'string') return path.dirname(episode.transcript)
  const video = episode.rawVideo ?? episode.subtitledVideo
  const stem = video ? path.basename(video, path.extname(video)) : episode.id
  return path.join(episode.path, `${stem}.subtitle-work`)
}

async function uniqueSubtitledPath(folderPath, stem) {
  let name = `${stem}_subtitled.mp4`
  let suffix = 2
  while (statSafe(path.join(folderPath, name))) {
    name = `${stem}_subtitled-${suffix}.mp4`
    suffix += 1
  }
  return path.join(folderPath, name)
}

function subtitleSteps(episode, skillDir) {
  const video = episode.rawVideo ?? episode.subtitledVideo
  if (!video) throw new Error('no video to transcribe')
  const work = workDirOf(episode)
  fs.mkdirSync(work, { recursive: true })
  const transcript = path.join(work, 'transcript.json')
  const reviewed = path.join(work, 'reviewed-transcript.json')
  const prepared = path.join(work, 'subtitle-transcript.json')
  const chapters = path.join(work, 'subtitle-chapters.json')
  const manifest = path.join(work, 'subtitle-manifest.json')
  return [
    {
      script: path.join(skillDir, 'scripts', 'bailian_transcribe.py'),
      args: [video, '--output', transcript, '--raw-output', path.join(work, 'bailian_asr.json'), '--language', 'zh'],
      output: transcript,
    },
    {
      script: path.join(skillDir, 'scripts', 'review_subtitles.py'),
      args: ['--video', video, '--transcript', transcript, '--output', reviewed,
        '--report', path.join(work, 'subtitle-review.json'), '--frames-dir', path.join(work, 'review-frames')],
      output: reviewed,
    },
    {
      script: path.join(skillDir, 'scripts', 'prepare_subtitles.py'),
      args: ['--transcript', reviewed, '--video', video, '--output', prepared,
        '--chapters-output', chapters, '--manifest-output', manifest,
        '--work-dir', path.join(work, 'cache'), '--resume'],
      output: prepared,
    },
  ]
}

async function burnStep(episode, skillDir) {
  const video = episode.rawVideo
  if (!video) throw new Error('no raw video to burn')
  const stem = path.basename(video, path.extname(video))
  const output = await uniqueSubtitledPath(episode.path, stem)
  const work = workDirOf(episode)
  const preview = path.join(work, 'preview-transcript.json')
  const transcript = episode.transcript
    ?? (statSafe(preview) ? preview : undefined)
  const srt = episode.srt ?? undefined
  const useSrt = srt !== undefined
    && (transcript === undefined || mtimeMs(srt) >= mtimeMs(transcript))
  if (useSrt && srt !== undefined) {
    return { script: path.join(skillDir, 'scripts', 'burn_subtitles.py'),
      args: ['--video', video, '--srt-input', srt, '--output', output], output }
  }
  if (transcript !== undefined) {
    const args = ['--video', video, '--transcript', transcript, '--output', output]
    const chapters = path.join(path.dirname(transcript), 'subtitle-chapters.json')
    if (statSafe(chapters)) args.push('--chapters', chapters)
    return { script: path.join(skillDir, 'scripts', 'burn_subtitles.py'), args, output }
  }
  throw new Error('no subtitle draft')
}

function mtimeMs(file) {
  const info = statSafe(file)
  return info ? info.mtimeMs : 0
}

function coverStep(episode, skillDir, title) {
  const video = episode.rawVideo ?? episode.subtitledVideo
  if (!video) throw new Error('no video to cover')
  const coverTitle = typeof title === 'string' && title.trim() !== '' ? title.trim() : episode.title
  const args = ['--video', video, '--title', coverTitle, '--output-root', episode.path]
  const subtitle = episode.srt ?? episode.transcript
  if (subtitle !== undefined) args.push('--subtitle', subtitle)
  const stem = path.basename(video, path.extname(video))
  return {
    script: path.join(skillDir, 'scripts', 'generate_oil_cover.py'),
    args,
    output: path.join(episode.path, `${stem}_3x4.png`),
  }
}

function findFreePort(start = 8765, end = 8785) {
  return new Promise((resolve) => {
    let port = start
    const attempt = () => {
      if (port >= end) {
        resolve(null)
        return
      }
      const current = port
      port += 1
      const server = net.createServer()
      server.unref()
      server.once('error', attempt)
      server.listen(current, '127.0.0.1', () => {
        server.close(() => resolve(current))
      })
    }
    attempt()
  })
}

async function waitHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok) return
      last = response.status
    } catch (error) {
      last = error
    }
    await sleep(250)
  }
  throw new Error(`preview did not start: ${String(last)}`)
}


// ---------------------------------------------------------------------------
// paths and state

function homeDir() {
  return os.homedir()
}

function expandHome(value) {
  const raw = String(value ?? '').trim()
  if (raw === '' || raw === '~') return raw === '' ? '' : homeDir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(homeDir(), ...raw.slice(2).split(/[\\/]+/).filter(Boolean))
  return raw
}

function dataDir() {
  const override = process.env.AGH_OIL_CREATOR_HOME
  return override && override.trim() !== '' ? path.resolve(expandHome(override)) : path.join(homeDir(), '.agh-oil-creator')
}

function settingsFile() {
  return path.join(dataDir(), 'settings.json')
}

function overlayFile() {
  return path.join(dataDir(), 'overlay.json')
}

function defaultLibraryRoot() {
  const videos = process.platform === 'darwin' ? 'Movies' : 'Videos'
  return path.join(homeDir(), videos, '视频项目')
}

function normalizePlatforms(input) {
  const seen = new Set()
  for (const value of Array.isArray(input) ? input : []) {
    const key = String(value ?? '').trim().toLowerCase()
    if (PLATFORMS.includes(key)) seen.add(key)
  }
  return PLATFORMS.filter((platform) => seen.has(platform))
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readSettings() {
  const raw = readJson(settingsFile(), {}) || {}
  return {
    libraryRoot: typeof raw.libraryRoot === 'string' && raw.libraryRoot.trim() !== ''
      ? expandHome(raw.libraryRoot)
      : defaultLibraryRoot(),
    enabledPlatforms: Array.isArray(raw.enabledPlatforms) ? normalizePlatforms(raw.enabledPlatforms) : [...PLATFORMS],
    scriptRules: typeof raw.scriptRules === 'string' ? raw.scriptRules : '',
  }
}

function saveSettings(settings) {
  writeJson(settingsFile(), {
    libraryRoot: settings.libraryRoot,
    enabledPlatforms: normalizePlatforms(settings.enabledPlatforms),
    scriptRules: settings.scriptRules,
  })
}

function readOverlay() {
  const raw = readJson(overlayFile(), {}) || {}
  return raw && typeof raw.episodes === 'object' && raw.episodes !== null ? raw.episodes : {}
}

function saveOverlay(episodes) {
  writeJson(overlayFile(), { episodes })
}

function overlayOf(episodes, id) {
  const entry = episodes[id]
  return entry && typeof entry === 'object' ? entry : {}
}

function markOf(episode) {
  return episode && typeof episode === 'object' ? episode : {}
}

// ---------------------------------------------------------------------------
// library catalog

function statSafe(target) {
  try {
    return fs.statSync(target)
  } catch {
    return null
  }
}

function listVideoFiles(dir) {
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const videos = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const ext = path.extname(entry.name).toLowerCase()
    if (!VIDEO_EXT.has(ext)) continue
    const full = path.join(dir, entry.name)
    const info = statSafe(full)
    if (!info || !info.isFile()) continue
    videos.push({ name: entry.name, path: full, size: info.size, mtimeMs: info.mtimeMs, subtitled: /_subtitled(-|\.|$)/i.test(entry.name) })
  }
  videos.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return videos
}

const COVER_EXT = ['.png', '.jpg', '.jpeg', '.webp']

// Upstream keeps generated covers flat in the episode folder as
// `<stem>_3x4.png`, `<stem>_4x3.png`, `<stem>_16x9.png` (see docs/files.md and
// generate.ts pickCoverLaunch). Discovery must use that same layout.
function coverRatioOf(name) {
  const ext = path.extname(name).toLowerCase()
  if (!COVER_EXT.includes(ext)) return null
  const stem = name.slice(0, name.length - ext.length)
  for (const ratio of COVER_RATIOS) {
    if (stem.endsWith(`_${ratio.replace(':', 'x')}`)) return ratio
  }
  return null
}

function listCoverFiles(dir) {
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    entries = []
  }
  const covers = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const ratio = coverRatioOf(entry.name)
    if (ratio === null) continue
    covers.push({ name: entry.name, path: path.join(dir, entry.name), ratio })
  }
  covers.sort((a, b) => COVER_RATIOS.indexOf(a.ratio) - COVER_RATIOS.indexOf(b.ratio))
  return covers
}

function hasCover(episode) {
  return episode.covers.length > 0
}

function missingCoverRatios(episode) {
  return COVER_RATIOS.filter((ratio) => !episode.covers.some((item) => item.ratio === ratio))
}

function titleOf(folder) {
  return folder.replace(/^\d{4}-\d{2}-\d{2}[_-]?/, '') || folder
}

function episodeInfo(libraryRoot, folder, episodes) {
  const dir = path.join(libraryRoot, folder)
  const info = statSafe(dir)
  if (!info || !info.isDirectory()) return null
  const videos = listVideoFiles(dir)
  const subtitled = videos.filter((item) => item.subtitled)
  const rawVideo = videos.find((item) => !item.subtitled) ?? null
  const covers = listCoverFiles(dir)
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    names = []
  }
  const record = overlayOf(episodes, folder)
  const publish = record.publish && typeof record.publish === 'object' ? record.publish : {}
  const published = PLATFORMS.filter((platform) => publish[platform] && publish[platform].status === 'published')
  const srt = names.find((name) => name.toLowerCase().endsWith('.srt')) ?? null
  const work = rawVideo
    ? path.join(dir, `${path.basename(rawVideo.path, path.extname(rawVideo.path))}.subtitle-work`)
    : dir
  const transcript = ['subtitle-transcript.json', 'preview-transcript.json', 'reviewed-transcript.json']
    .map((name) => path.join(work, name))
    .find((file) => statSafe(file)) ?? null
  const episode = {
    id: folder,
    title: titleOf(folder),
    path: dir,
    topic: names.includes('topic.md'),
    script: names.includes('script.md'),
    article: names.includes('公众号文章'),
    rawVideo: rawVideo ? rawVideo.path : null,
    subtitledVideo: subtitled.length > 0 ? subtitled[0].path : null,
    srt: srt ? path.join(dir, srt) : null,
    transcript,
    covers,
    readyToRecord: record.readyToRecord === true,
    studioPath: typeof record.studioPath === 'string' ? record.studioPath : null,
    publish,
    published,
  }
  episode.stage = stageOf(episode)
  return episode
}

function stageOf(episode) {
  if (episode.published.length > 0) return '已发布'
  if (episode.publish && Object.values(episode.publish).some((item) => item && item.status === 'draft')) return '草稿'
  if (episode.rawVideo && episode.subtitledVideo && hasCover(episode)) return '待发布'
  if (episode.rawVideo && episode.script) return '成片已导出'
  if (episode.rawVideo) return '成片已导出'
  if (episode.readyToRecord) return '待录制'
  if (episode.script) return '脚本就绪'
  if (episode.topic) return '选题就绪'
  return '待开始'
}

function listEpisodes(settings) {
  const root = settings.libraryRoot
  const info = statSafe(root)
  if (!info || !info.isDirectory()) return { root, exists: false, episodes: [] }
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    entries = []
  }
  const episodes = readOverlay()
  const items = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const item = episodeInfo(root, entry.name, episodes)
    if (item) items.push(item)
  }
  items.sort((a, b) => b.id.localeCompare(a.id))
  return { root, exists: true, episodes: items }
}

function findEpisode(settings, id) {
  const folder = String(id ?? '').trim()
  if (folder === '') throw new Error('id 不能空：传这一集的文件夹名，例如 2026-08-13_DeepSeek 安装上手')
  if (folder.includes('/') || folder.includes('\\') || folder === '.' || folder === '..') {
    throw new Error('id 是资料目录下的文件夹名，不是路径')
  }
  const episode = episodeInfo(settings.libraryRoot, folder, readOverlay())
  if (!episode) throw new Error(`找不到这一集：${path.join(settings.libraryRoot, folder)}`)
  return episode
}

// ---------------------------------------------------------------------------
// capability detection

function findSkillDir(name) {
  for (const base of SKILL_CANDIDATE_DIRS) {
    const dir = path.join(homeDir(), base, name)
    if (statSafe(path.join(dir, 'SKILL.md'))) return dir
  }
  return null
}

function pythonOf(skillDir) {
  const venv = process.platform === 'win32'
    ? path.join(skillDir, '.venv', 'Scripts', 'python.exe')
    : path.join(skillDir, '.venv', 'bin', 'python')
  if (statSafe(venv)) return venv
  const venv3 = process.platform === 'win32'
    ? path.join(skillDir, '.venv', 'Scripts', 'python3.exe')
    : path.join(skillDir, '.venv', 'bin', 'python3')
  if (statSafe(venv3)) return venv3
  return process.platform === 'win32' ? 'python' : 'python3'
}

function hasVenv(skillDir) {
  const candidates = process.platform === 'win32'
    ? [path.join(skillDir, '.venv', 'Scripts', 'python.exe'), path.join(skillDir, '.venv', 'Scripts', 'python3.exe')]
    : [path.join(skillDir, '.venv', 'bin', 'python3'), path.join(skillDir, '.venv', 'bin', 'python')]
  return candidates.some((candidate) => Boolean(statSafe(candidate)))
}

function hasCommand(command) {
  const dirs = [
    ...(process.env.PATH || '').split(path.delimiter),
    path.join(homeDir(), '.local', 'bin'),
    path.join(homeDir(), 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ]
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of dirs) {
    if (!dir) continue
    for (const extension of extensions) {
      if (statSafe(path.join(dir, `${command}${extension}`))) return path.join(dir, `${command}${extension}`)
    }
  }
  return null
}

function subtitleStatus(dir) {
  if (!dir) return { state: 'missing', detail: '未发现 oil-subtitle；生成和烧录字幕不可用。' }
  const setup = path.join(dir, 'setup.sh')
  const scripts = ['preview_editor.py', 'burn_subtitles.py', 'prepare_subtitles.py', 'review_subtitles.py', 'bailian_transcribe.py']
  const missing = scripts.filter((name) => !statSafe(path.join(dir, 'scripts', name)))
  if (!hasVenv(dir) || !statSafe(setup) || missing.length > 0) {
    return {
      state: 'missing',
      detail: `已发现 oil-subtitle 目录，但尚未完成 setup.sh 或缺少脚本（${missing.join('、') || 'venv'}）；执行 bash "${setup}" 后重试。`,
    }
  }
  return { state: 'ready', detail: '已发现 oil-subtitle 字幕工作流（transcribe → review → prepare）。' }
}

function coverStatus(dir) {
  if (!dir) return { state: 'missing', detail: '未发现 oil-cover；封面生成不可用。' }
  if (!statSafe(path.join(dir, 'scripts', 'generate_oil_cover.py'))) {
    return { state: 'missing', detail: '已发现 oil-cover 目录，但缺少 scripts/generate_oil_cover.py；重新克隆该技能后重试。' }
  }
  return { state: 'ready', detail: '已发现 oil-cover 封面工作流。' }
}

function inspectCapabilities(settings) {
  const libraryInfo = statSafe(settings.libraryRoot)
  let writable = false
  try {
    fs.accessSync(settings.libraryRoot, fs.constants.R_OK | fs.constants.W_OK)
    writable = true
  } catch {
    writable = false
  }
  const subtitleDir = findSkillDir('oil-subtitle')
  const coverDir = findSkillDir('oil-cover')
  const subtitle = subtitleStatus(subtitleDir)
  const cover = coverStatus(coverDir)
  const egoBrowser = hasCommand('ego-browser')
  const screenStudio = process.platform === 'darwin'
    ? ['/Applications/Screen Studio.app', path.join(homeDir(), 'Applications', 'Screen Studio.app')].some((item) => Boolean(statSafe(item)))
    : false

  return {
    library: {
      state: libraryInfo && libraryInfo.isDirectory() ? (writable ? 'ready' : 'missing') : 'missing',
      required: true,
      detail: libraryInfo && libraryInfo.isDirectory()
        ? (writable ? '内容目录可读写。' : '内容目录存在，但当前进程没有读写权限。')
        : '内容目录不存在，需要先选择或新建目录。',
      path: settings.libraryRoot,
    },
    screenStudio: {
      state: screenStudio ? 'ready' : (process.platform === 'darwin' ? 'missing' : 'unsupported'),
      required: false,
      detail: screenStudio
        ? '已发现 Screen Studio，可绑定工程。'
        : (process.platform === 'darwin' ? '未发现 Screen Studio；工程绑定只是记录路径，打开不可用。' : 'Screen Studio 仅支持 macOS。'),
    },
    subtitles: {
      state: subtitle.state,
      required: false,
      detail: subtitle.detail,
      path: subtitleDir,
      burn: Boolean(subtitleDir && statSafe(path.join(subtitleDir, 'scripts', 'burn_subtitles.py'))),
    },
    covers: {
      state: cover.state,
      required: false,
      detail: cover.detail,
      path: coverDir,
    },
    dashscopeKey: { state: process.env.DASHSCOPE_API_KEY ? 'ready' : 'missing', required: false, detail: process.env.DASHSCOPE_API_KEY ? '百炼转录凭据已配置。' : '未配置 DASHSCOPE_API_KEY，字幕转录不可用。' },
    zenmuxKey: { state: process.env.ZENMUX_API_KEY ? 'ready' : 'missing', required: false, detail: process.env.ZENMUX_API_KEY ? 'ZenMux 封面凭据已配置。' : '未配置 ZENMUX_API_KEY，封面生成不可用。' },
    egoBrowser: {
      state: egoBrowser ? 'ready' : 'missing',
      required: false,
      detail: egoBrowser
        ? `已发现 ${egoBrowser}，可回收发布数据。`
        : '未发现 PATH 里的 ego-browser 命令；发布数据回收不可用。',
      path: egoBrowser ?? undefined,
    },
  }
}

function capabilityLines(capabilities) {
  const rows = []
  const ready = Object.values(capabilities).filter((item) => item.state === 'ready').length
  for (const [key, item] of Object.entries(capabilities)) {
    rows.push(`- ${key}: ${item.state}${item.required ? '（必需）' : ''} — ${item.detail}`)
  }
  return { ready, total: Object.keys(capabilities).length, rows }
}

function guideText(settings, capabilities) {
  const summary = capabilityLines(capabilities)
  return [
    '# 内容工作台指引',
    '',
    `内容目录：${settings.libraryRoot}`,
    `启用的平台：${settings.enabledPlatforms.length === 0 ? '（全部关闭）' : settings.enabledPlatforms.map((item) => PLATFORM_LABEL[item] || item).join('、')}`,
    `能力状态：${summary.ready}/${summary.total} 就绪`,
    '',
    '## 磁盘约定',
    '- 一集一个子文件夹，命名为 `YYYY-MM-DD_可读标题`，放在内容目录下。',
    '- 选题 `topic.md`，脚本 `script.md`，成片是文件夹里的 MP4 / MOV。',
    '- 带字幕成片命名为 `*_subtitled.mp4`；封面直接放在这一集文件夹里，文件名以 `_3x4.png` / `_4x3.png` / `_16x9.png` 结尾。',
    '- 公众号成稿放在 `公众号文章/`。',
    '- 工作台只保存绑定、阶段和发布标记（overlay），正文始终是磁盘上的文件。',
    '',
    '## 能力',
    ...summary.rows,
    '',
    '## 工作流',
    '1. 选题与脚本：`oil_create_content` 建文件夹，正文用文件工具写。',
    '2. 录制与导出：在 Screen Studio 里录制并导出 MP4 到这一集的文件夹；`oil_update_content` 绑定工程。',
    '3. 等成片落盘：`oil_wait_export`。',
    '4. 字幕：`oil_generate_subtitles` 启动后台转录（bailian_transcribe → review_subtitles → prepare_subtitles）；`oil_media_job_status` 看进度，`oil_open_subtitle_preview` 打开预览核对，用户确认后 `oil_burn_subtitles`。',
    '5. 封面：`oil_generate_cover` 启动后台生成（3:4 / 4:3 / 16:9，产物直接落在这一集文件夹），`oil_media_job_status` 等完成，再用 `oil_prepare_visual_review` 核对三画幅，`oil_save_visual_review` 存 verdict / summary / findings；缺画幅不能判通过。',
    '6. 发布：`oil_update_content` 标记草稿或已发布；最终发表必须由用户自己点。',
    '7. 数据回收：`oil_sync_publish`（ego-browser 打开已登录后台，把标题 / 链接 / 播放 / 赞 / 评论写回 overlay，90 秒缓存）。',
    '',
    '## 边界',
    '- 不替你录屏、剪时间线、导出、写四平台发布包或上传，也不写公众号成稿。',
    '- 平台数据回收依赖已登录的创作者后台和 PATH 里的 ego-browser；没有时该项明确不可用，其余照常。',
    '- 任何写入先预览；整理库默认只预览，不删文件。',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// local workflow helpers

function todayStamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function readableTitle(raw) {
  return String(raw ?? '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

async function waitForStableVideo(dir, timeoutSec, signal) {
  const deadline = Date.now() + timeoutSec * 1000
  let previous = null
  for (;;) {
    const videos = listVideoFiles(dir).filter((item) => !item.subtitled)
    const latest = videos[0] ?? null
    if (latest && previous && previous.name === latest.name && latest.size > 0 && previous.size === latest.size) {
      return { video: latest, stable: true }
    }
    previous = latest
    if (Date.now() + 1000 > deadline) break
    await sleep(1000, signal)
  }
  const videos = listVideoFiles(dir).filter((item) => !item.subtitled)
  return { video: videos[0] ?? null, stable: false }
}

// --- publish data collection (ego-browser + bundled Ego script) -------------

function collectCacheFile() {
  return path.join(dataDir(), 'collect-cache.json')
}

function readCollectCache() {
  const raw = readJson(collectCacheFile(), null)
  return raw && typeof raw === 'object' && Array.isArray(raw.collected) ? raw : null
}

function titleKey(value) {
  return String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

function titleScore(local, remote) {
  const left = titleKey(local)
  const right = titleKey(remote)
  if (left === '' || right === '') return 0
  if (left === right) return 1
  if (left.includes(right) || right.includes(left)) return 0.9
  return 0
}

function collectScriptSource() {
  return fs.readFileSync(fileURLToPath(new URL('./lib/collect-publish.mjs', import.meta.url)), 'utf8')
}

function runCollect({ platforms, targets, signal }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('ego-browser', ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
    } catch (error) {
      reject(new Error(`ego-browser 启动失败：${messageOf(error)}`))
      return
    }
    const prelude = [
      `var OIL_COLLECT_PLATFORMS = ${JSON.stringify(platforms.join(','))};`,
      targets.length > 0 ? `var OIL_COLLECT_TARGETS = ${JSON.stringify(targets)};` : '',
      `var OIL_COLLECT_SPACE = ${JSON.stringify(`oil-collect-${process.pid}-${Date.now()}`)};`,
      'var OIL_COLLECT_KEEP = "0";',
      'var OIL_COLLECT_CLEANUP_STALE = "1";',
      'var OIL_COLLECT_CLEANUP_NAMES = "";',
    ].filter(Boolean).join('\n')
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      signal?.removeEventListener?.('abort', onAbort)
      fn(value)
    }
    const onAbort = () => {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      finish(reject, signal.reason ?? new Error('aborted'))
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    child.once('error', (error) => finish(reject, error.code === 'ENOENT'
      ? new Error('未找到 ego-browser；安装 Ego Lite 并把 ego-browser 加入 PATH。')
      : error))
    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    try {
      child.stdin?.end(`${prelude}\n${collectScriptSource()}`)
    } catch (error) {
      finish(reject, new Error(`无法把收集脚本写入 ego-browser：${messageOf(error)}`))
      return
    }
    child.once('exit', (code) => {
      const lines = `${stdout}\n${stderr}`.split(/\n/).map((line) => line.trim()).filter((line) => line.startsWith('{'))
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          const value = JSON.parse(lines[index])
          if (value && Array.isArray(value.collected)) {
            finish(resolve, value)
            return
          }
        } catch { /* not the data line */ }
      }
      const detail = (stderr.trim() || stdout.trim()).slice(-800)
      finish(reject, new Error(`ego-browser 未返回可解析的收集结果（退出码 ${code}）${detail ? `：${detail}` : ''}`))
    })
  })
}

async function syncPublish(episodes, platforms, targets, signal) {
  const result = await runCollect({ platforms, targets, signal })
  const wanted = Array.isArray(result.collected) ? result.collected : []
  const matched = applyCollected(wanted, episodes)
  return {
    matched: matched.length,
    pages: wanted.map((page) => ({
      platform: page.platform,
      count: Array.isArray(page.items) ? page.items.length : 0,
      loginRequired: page.loginRequired === true,
      error: typeof page.error === 'string' ? page.error : undefined,
    })),
    collected: wanted,
  }
}

function applyCollected(wanted, episodes) {
  const matches = []
  for (const page of wanted) {
    const posts = Array.isArray(page.items) ? page.items : []
    const used = new Set()
    for (const episode of episodes) {
      let best = null
      for (const post of posts) {
        if (typeof post.title !== 'string') continue
        const key = post.remoteId ?? post.url ?? post.title
        if (used.has(key)) continue
        const score = titleScore(episode.title, post.title)
        if (score < 0.85) continue
        if (!best || score > best.score) best = { episode, post, score, key }
      }
      if (!best) continue
      used.add(best.key)
      matches.push({ id: best.episode.id, platform: page.platform, post: best.post })
    }
  }
  if (matches.length > 0) {
    const overlay = readOverlay()
    for (const match of matches) {
      const record = { ...overlayOf(overlay, match.id) }
      const publish = { ...(record.publish && typeof record.publish === 'object' ? record.publish : {}) }
      const entry = { status: 'published', syncedAt: new Date().toISOString() }
      if (typeof match.post.url === 'string' && match.post.url !== '') entry.url = match.post.url
      if (typeof match.post.remoteId === 'string' && match.post.remoteId !== '') entry.remoteId = match.post.remoteId
      for (const key of ['views', 'likes', 'comments']) {
        if (typeof match.post[key] === 'number') entry[key] = match.post[key]
      }
      publish[match.platform] = entry
      record.publish = publish
      overlay[match.id] = record
    }
    saveOverlay(overlay)
  }
  return matches
}


function reviewPaths(dir) {
  return {
    json: path.join(dir, 'visual-review.json'),
    markdown: path.join(dir, 'visual-review.md'),
  }
}

function readCoverImage(file, limit = 6 * 1024 * 1024) {
  const info = statSafe(file)
  if (!info || !info.isFile() || info.size > limit) return null
  const ext = path.extname(file).toLowerCase()
  const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png'
  try {
    return { data: fs.readFileSync(file).toString('base64'), mimeType }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// parameters

const guideParameters = objectSchema({})

const listParameters = objectSchema({
  limit: optionalInt('最多列出几集，默认 20', 1, 200),
  stage: optionalStr('只看某个阶段，例如 待发布 / 待录制 / 已发布'),
})

const scriptRulesParameters = objectSchema({
  text: optionalStr('完整的脚本规则文本。不传表示读取；空字符串表示清空。'),
})

const setupParameters = objectSchema({
  apply: optionalBool('false 只预览；true 在用户确认后保存。'),
  libraryRoot: optionalStr('已存在的绝对内容目录，或以 ~/ 开头。'),
  enabledPlatforms: optionalEnumArray('启用的平台完整列表；空数组表示全部关闭。', PLATFORMS),
})

const createParameters = objectSchema({
  title: str('这一期的标题，例如「DeepSeek 安装上手」。连字符会变成空格。'),
  topic: optionalStr('写进 topic.md 的选题说明；不传只建文件夹。'),
})

const updateParameters = objectSchema({
  id: str('这一集的文件夹名。'),
  readyToRecord: optionalBool('true 标记为待录制。'),
  studioPath: optionalStr('绑定 Screen Studio 工程路径（.screenstudio）。'),
  publishPlatform: optionalEnum('要标记的平台，必须和 publishStatus 一起传。', PLATFORMS),
  publishStatus: optionalEnum('该平台的发布标记。', PUBLISH_STATUSES),
  publishUrl: optionalStr('已发布时的作品链接。'),
})

const profileParameters = objectSchema({
  enabledPlatforms: optionalEnumArray('启用的平台完整列表；不传表示读取。', PLATFORMS),
})

const organizeParameters = objectSchema({
  apply: optionalBool('false 只预览；true 真正改名。'),
  ids: optionalStrArray('只整理这些文件夹名；不传表示整个资料目录。'),
})

const waitParameters = objectSchema({
  id: str('这一集的文件夹名。'),
  timeoutSec: optionalInt('最多等多少秒，默认 120，上限 600', 5, 600),
})

const subtitlesParameters = objectSchema({
  id: str('这一集的文件夹名。'),
})

const burnParameters = objectSchema({
  id: str('这一集的文件夹名。'),
})

const coverParameters = objectSchema({
  id: str('这一集的文件夹名。'),
  title: optionalStr('封面主标题；不传用文件夹标题。'),
})

const reviewParameters = objectSchema({
  id: str('这一集的文件夹名。'),
})

function enumStr(description, values) {
  return {
    [Kind]: 'Union',
    anyOf: values.map((value) => ({ [Kind]: 'Literal', const: value, type: 'string' })),
    description,
  }
}

const visualFindingSchema = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    severity: enumStr('问题级别。', ['info', 'warning', 'blocking']),
    asset: str('受影响的画幅或文件名。'),
    issue: str('发现的具体问题。'),
    suggestion: optionalStr('建议的修改方式。'),
  },
  required: ['severity', 'asset', 'issue'],
}

const saveReviewParameters = objectSchema({
  id: str('这一集的文件夹名。'),
  verdict: enumStr('审查结论；pass 只在三画幅都齐全且可用时使用。', ['pass', 'needs_changes']),
  summary: str('视觉审查结论：通过或不通过，以及具体问题。'),
  findings: {
    [Kind]: 'Array',
    type: 'array',
    items: visualFindingSchema,
    description: '逐张封面的结构化问题清单；没有问题时传空数组。',
  },
}, ['id', 'verdict', 'summary', 'findings'])

const syncParameters = objectSchema({
  id: optionalStr('只同步这一集；不传表示整个资料目录。'),
  platform: optionalEnum('只回收这个平台。', PLATFORMS),
  force: optionalBool('true 跳过 90 秒缓存，重新打开创作者后台。'),
})

const jobStatusParameters = objectSchema({
  id: str('这一集的文件夹名。'),
  field: optionalEnum('任务类型；不传表示三项都看。', ['subtitleJob', 'burn', 'coverJob']),
  waitSec: optionalInt('最多异步等多少秒，默认 0（只查一次），上限 120', 0, 120),
})

const jobCancelParameters = objectSchema({
  id: str('这一集的文件夹名。'),
  field: optionalEnum('要停止的任务类型；不传表示全部。', ['subtitleJob', 'burn', 'coverJob']),
})

const studioParameters = objectSchema({
  id: str('这一集的文件夹名。'),
})

const FIELDS = ['subtitleJob', 'burn', 'coverJob']

// ---------------------------------------------------------------------------
// plugin

export const name = 'agh-oil-creator'

export function apply(ctx) {
  ctx.tools.register({
    name: 'oil_creator_guide',
    description:
      '内容工作台自举指引：返回完整工作流（选题、脚本规则、字幕、封面、发布、数据回收）和当前能力状态。用户问「这个插件怎么用」或你不确定下一步时先调用。',
    parameters: guideParameters,
    meta: READ_META,
    async execute() {
      try {
        const settings = readSettings()
        const capabilities = inspectCapabilities(settings)
        return ok(guideText(settings, capabilities))
      } catch (error) {
        return failure(`读取指引失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_list_content',
    description:
      '列出内容目录里的每一集：文件夹名、标题、阶段（已发布 / 待发布 / 成片已导出 / 待录制 / 脚本就绪 / 选题就绪）、成片、字幕、封面和文章是否存在。先列目录再决定推进哪一步。',
    parameters: listParameters,
    meta: READ_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const library = listEpisodes(settings)
        if (!library.exists) {
          return ok(`内容目录不存在：${library.root}\n先在工作台设置里选择或新建目录，再用 oil_creator_setup({ "libraryRoot": "...", "apply": true }) 保存。`)
        }
        const wanted = typeof args.stage === 'string' && args.stage.trim() !== '' ? args.stage.trim() : null
        const items = library.episodes.filter((item) => (wanted ? item.stage === wanted : true)).slice(0, args.limit || 20)
        if (items.length === 0) return ok(`内容目录 ${library.root} 里没有符合条件的片子。`)
        const lines = [`内容目录：${library.root}`, `共 ${library.episodes.length} 集，列出 ${items.length} 集：`]
        for (const item of items) {
          const flags = [
            item.topic ? '选题' : '',
            item.script ? '脚本' : '',
            item.rawVideo ? '成片' : '',
            item.subtitledVideo ? '字幕成片' : '',
            item.covers.length > 0 ? `封面${item.covers.length}` : '',
            item.article ? '文章' : '',
          ].filter(Boolean)
          lines.push(`- ${item.id}｜${item.stage}${flags.length > 0 ? `｜${flags.join(' ')}` : ''}${item.studioPath ? '｜已绑工程' : ''}`)
        }
        return ok(lines.join('\n'))
      } catch (error) {
        return failure(`列目录失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_script_rules',
    description:
      '读或写脚本规则（人设）：语气、结构、目标观众和禁忌，每次写 script.md 都要遵守。不传 text 表示读取；传 text 保存；空字符串清空。第一次写之前先问清用户的人设；之后把新的长期偏好合并进现有规则，不要整体覆盖。',
    parameters: scriptRulesParameters,
    meta: WRITE_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        if (typeof args.text !== 'string') {
          return ok(settings.scriptRules.trim() === '' ? '还没有脚本规则。写 script.md 前先问清语气、结构、禁忌和目标观众，再用 oil_script_rules 存下。' : settings.scriptRules)
        }
        settings.scriptRules = args.text
        saveSettings(settings)
        return ok(args.text.trim() === '' ? '脚本规则已清空。' : `脚本规则已保存（${args.text.length} 字）。`)
      } catch (error) {
        return failure(`保存脚本规则失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_creator_setup',
    description:
      '检查内容工作台：内容目录、可选能力（Screen Studio、字幕、封面）、凭据状态和当前配置。不传字段只做只读诊断；候选变更默认只预览，apply=true 才保存。只有用户确认了确切的目录和平台变更后再传 apply=true。',
    parameters: setupParameters,
    meta: WRITE_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const changes = {}
        if (typeof args.libraryRoot === 'string') {
          const root = expandHome(args.libraryRoot)
          if (root === '') return failure('libraryRoot 不能空；要清空请直接改配置文件。')
          const info = statSafe(root)
          if (!info || !info.isDirectory()) {
            return failure(`目录不存在：${root}\n请让用户在系统目录选择器里明确选择或新建目录，再重试；本工具不会创建目录。`)
          }
          changes.libraryRoot = root
        }
        if (Array.isArray(args.enabledPlatforms)) changes.enabledPlatforms = normalizePlatforms(args.enabledPlatforms)
        const next = { ...settings, ...changes }
        const applied = args.apply === true && Object.keys(changes).length > 0
        if (applied) saveSettings(next)
        const capabilities = inspectCapabilities(next)
        const summary = capabilityLines(capabilities)
        const lines = [
          applied ? '已保存配置。' : (Object.keys(changes).length > 0 ? '预览（未保存）：' : '当前配置：'),
          `内容目录：${next.libraryRoot}`,
          `启用的平台：${next.enabledPlatforms.length === 0 ? '（全部关闭）' : next.enabledPlatforms.map((item) => PLATFORM_LABEL[item] || item).join('、')}`,
          `能力：${summary.ready}/${summary.total} 就绪`,
          ...Object.entries(capabilities).map(([key, item]) => `- ${key}: ${item.state} — ${item.detail}`),
        ]
        if (!applied && Object.keys(changes).length > 0) {
          lines.push('', '确认无误后，用同一组字段加 "apply": true 再调一次。')
        }
        return ok(lines.join('\n'))
      } catch (error) {
        return failure(`检查环境失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_create_content',
    description:
      '按今天的日期在内容目录里新建一个 YYYY-MM-DD_标题 的文件夹，可选写入 topic.md。标题里的连字符和下滑线变成空格；不会覆盖已有文件夹。',
    parameters: createParameters,
    meta: WRITE_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const title = readableTitle(args.title)
        if (title === '') return failure('title 不能空：写清这一期讲什么。')
        const rootInfo = statSafe(settings.libraryRoot)
        if (!rootInfo || !rootInfo.isDirectory()) {
          return failure(`内容目录不存在：${settings.libraryRoot}\n先用 oil_creator_setup 确认一个已存在的目录。`)
        }
        let folder = `${todayStamp()}_${title}`
        let target = path.join(settings.libraryRoot, folder)
        let suffix = 2
        while (statSafe(target)) {
          folder = `${todayStamp()}_${title} (${suffix})`
          target = path.join(settings.libraryRoot, folder)
          suffix += 1
        }
        fs.mkdirSync(target, { recursive: false })
        if (typeof args.topic === 'string' && args.topic.trim() !== '') {
          fs.writeFileSync(path.join(target, 'topic.md'), `# ${title}\n\n${args.topic.trim()}\n`, 'utf8')
        }
        return ok(`已新建：${target}\nid: ${folder}\n下一步：把选题或脚本写进这一集的 topic.md / script.md，再用 oil_update_content 绑工程或标阶段。`)
      } catch (error) {
        return failure(`新建内容失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_update_content',
    description:
      '写工作台的 overlay 标记：待录制、绑定 Screen Studio 工程、某平台的发布草稿或已发布（可带链接）。改 topic.md 或 script.md 请直接用文件工具写正文。',
    parameters: updateParameters,
    meta: WRITE_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        const episodes = readOverlay()
        const record = { ...overlayOf(episodes, episode.id) }
        if (args.readyToRecord !== undefined) record.readyToRecord = args.readyToRecord === true
        if (typeof args.studioPath === 'string' && args.studioPath.trim() !== '') {
          const studio = expandHome(args.studioPath)
          if (!statSafe(studio)) return failure(`工程路径不存在：${studio}`)
          record.studioPath = studio
        }
        const hasPlatform = typeof args.publishPlatform === 'string'
        const hasStatus = typeof args.publishStatus === 'string'
        if (hasPlatform !== hasStatus) return failure('publishPlatform 和 publishStatus 要一起传。')
        if (hasPlatform && hasStatus) {
          if (!PLATFORMS.includes(args.publishPlatform)) return failure(`未知平台：${args.publishPlatform}`)
          if (!PUBLISH_STATUSES.includes(args.publishStatus)) return failure(`未知发布状态：${args.publishStatus}`)
          const publish = { ...(record.publish && typeof record.publish === 'object' ? record.publish : {}) }
          publish[args.publishPlatform] = {
            status: args.publishStatus,
            ...(typeof args.publishUrl === 'string' && args.publishUrl.trim() !== '' ? { url: args.publishUrl.trim() } : {}),
            updatedAt: new Date().toISOString(),
          }
          record.publish = publish
        }
        episodes[episode.id] = record
        saveOverlay(episodes)
        const updated = findEpisode(settings, episode.id)
        return ok(`已更新 ${updated.id}：阶段 ${updated.stage}${updated.studioPath ? `，工程 ${updated.studioPath}` : ''}${updated.published.length > 0 ? `，已发布 ${updated.published.join('、')}` : ''}`)
      } catch (error) {
        return failure(`更新失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_creator_profile',
    description: '读或改启用平台列表（enabledPlatforms）。不传列表表示读取；传完整列表表示替换，空数组表示全部关闭。AI 发布和数据同步只处理启用的平台。',
    parameters: profileParameters,
    meta: WRITE_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        if (!Array.isArray(args.enabledPlatforms)) {
          return ok(settings.enabledPlatforms.length === 0 ? '当前没有启用任何平台。' : `启用的平台：${settings.enabledPlatforms.map((item) => PLATFORM_LABEL[item] || item).join('、')}`)
        }
        settings.enabledPlatforms = normalizePlatforms(args.enabledPlatforms)
        saveSettings(settings)
        return ok(settings.enabledPlatforms.length === 0 ? '已全部关闭：后续不执行发布和数据同步。' : `已保存：${settings.enabledPlatforms.map((item) => PLATFORM_LABEL[item] || item).join('、')}`)
      } catch (error) {
        return failure(`保存平台配置失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_organize_library',
    description:
      '预览或执行资料目录整理：文件夹改成 YYYY-MM-DD_可读标题，缺日期时用文件夹时间补，标题里的连字符和下滑线变成空格。默认只预览，不删文件；传 apply=true 真正改名。',
    parameters: organizeParameters,
    meta: WRITE_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const rootInfo = statSafe(settings.libraryRoot)
        if (!rootInfo || !rootInfo.isDirectory()) return failure(`内容目录不存在：${settings.libraryRoot}`)
        const wanted = Array.isArray(args.ids) && args.ids.length > 0 ? new Set(args.ids.map((item) => String(item))) : null
        const moves = []
        for (const folder of fs.readdirSync(settings.libraryRoot)) {
          if (folder.startsWith('.') || folder.startsWith('@')) continue
          if (wanted && !wanted.has(folder)) continue
          const full = path.join(settings.libraryRoot, folder)
          const info = statSafe(full)
          if (!info || !info.isDirectory()) continue
          const dateMatch = /^(\d{4})[-_.]?(\d{2})[-_.]?(\d{2})/.exec(folder)
          let stamp = dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : null
          if (!stamp) {
            const d = new Date(info.birthtimeMs || info.mtimeMs)
            const pad = (value) => String(value).padStart(2, '0')
            stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
          }
          const body = readableTitle(folder.replace(/^\d{4}[-_.]?\d{2}[-_.]?\d{2}[-_.]?\s*/, ''))
          const targetName = body === '' ? folder : `${stamp}_${body}`
          if (targetName === folder) continue
          moves.push({ from: folder, to: targetName, exists: Boolean(statSafe(path.join(settings.libraryRoot, targetName))) })
        }
        if (moves.length === 0) return ok('没有需要改名的文件夹。')
        const lines = [`${args.apply === true ? '已改名' : '预览（未改名）'}共 ${moves.length} 项：`]
        const conflicts = moves.filter((item) => item.exists)
        if (conflicts.length > 0) {
          return failure(`有 ${conflicts.length} 个目标名已存在，先手动处理：\n${conflicts.map((item) => `- ${item.from} → ${item.to}`).join('\n')}`)
        }
        if (args.apply === true) {
          for (const item of moves) {
            fs.renameSync(path.join(settings.libraryRoot, item.from), path.join(settings.libraryRoot, item.to))
            lines.push(`- ${item.from} → ${item.to}`)
          }
        } else {
          for (const item of moves) lines.push(`- ${item.from} → ${item.to}`)
          lines.push('', '确认后传 "apply": true 再调一次。')
        }
        return ok(lines.join('\n'))
      } catch (error) {
        return failure(`整理失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_wait_export',
    description: '等这一集文件夹里出现大小稳定的 MP4 / MOV（默认最多等 120 秒）。成片还在导出时再调一次，不要假装已经完成。',
    parameters: waitParameters,
    meta: READ_META,
    async execute(args = {}, exec) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        const timeoutSec = Math.min(Math.max(Number(args.timeoutSec) || 120, 5), 600)
        const result = await waitForStableVideo(episode.path, timeoutSec, exec?.signal)
        if (!result.video) {
          return failure(`等了 ${timeoutSec} 秒，${episode.path} 里还没有 MP4 / MOV。先在 Screen Studio 里导出成片到这个文件夹，再调一次 oil_wait_export。`)
        }
        if (!result.stable) {
          return ok(`发现 ${result.video.name}（${(result.video.size / 1024 / 1024).toFixed(1)} MB），但大小还在变，可能仍在写入。稍后再调一次确认落盘。`)
        }
        return ok(`成片已落盘：${result.video.name}（${(result.video.size / 1024 / 1024).toFixed(1)} MB）\n下一步：oil_generate_subtitles，或 oil_generate_cover 出封面。`)
      } catch (error) {
        return failure(`等导出失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_generate_subtitles',
    description:
      '启动本机 oil-subtitle 字幕工作流（转录 → 审校 → 排版）作为后台任务，立即返回，不阻塞对话。用 oil_media_job_status 看进度，完成后用 oil_open_subtitle_preview 打开预览。缺少 oil-subtitle 或百炼凭据时返回可读的安装步骤，不会假装成功。',
    parameters: subtitlesParameters,
    meta: EXTERNAL_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        if (!(episode.rawVideo || episode.subtitledVideo)) {
          return failure(`这一集还没有成片：${episode.path}\n先在 Screen Studio 里导出 MP4 到该文件夹，再调 oil_wait_export 确认落盘。`)
        }
        const capabilities = inspectCapabilities(settings)
        if (capabilities.subtitles.state !== 'ready') {
          return failure(`字幕工作流不可用：${capabilities.subtitles.detail}\n安装：git clone https://github.com/oil-oil/oil-subtitle ~/.agents/skills/oil-subtitle，然后运行一次该目录的 setup.sh。`)
        }
        if (capabilities.dashscopeKey.state !== 'ready') {
          return failure('未配置 DASHSCOPE_API_KEY：字幕转录使用百炼，请在运行环境里配置该凭据后重试。')
        }
        const skillDir = capabilities.subtitles.path
        const steps = subtitleSteps(episode, skillDir)
        const started = startMediaJob({
          id: episode.id,
          field: 'subtitleJob',
          python: pythonOf(skillDir),
          steps,
          label: `字幕：${episode.id}`,
        })
        if (!started.started) {
          return ok(`字幕工作流已经在跑（pid ${started.job.pid}）：${episode.id}\n用 oil_media_job_status 查看进度，不要重复启动。`)
        }
        return ok([
          `已启动字幕工作流（pid ${started.job.pid}）：${episode.id}`,
          `三步：bailian_transcribe.py → review_subtitles.py → prepare_subtitles.py`,
          `产物目录：${workDirOf(episode)}`,
          '用 oil_media_job_status({ "id": ..., "field": "subtitleJob", "waitSec": 30 }) 等进度；完成后用 oil_open_subtitle_preview 打开预览核对专有名词，用户确认后再 oil_burn_subtitles。',
        ].join('\n'))
      } catch (error) {
        return failure(`出字幕失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_burn_subtitles',
    description:
      '在用户确认字幕稿后，启动 oil-subtitle 后台烧录：按字幕草稿生成 *_subtitled.mp4，不覆盖原片。用 oil_media_job_status 查看进度；没有字幕稿或工作流不可用时返回具体步骤。',
    parameters: burnParameters,
    meta: EXTERNAL_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        if (!episode.rawVideo) return failure(`没有可烧录的未带字幕成片：${episode.path}`)
        const capabilities = inspectCapabilities(settings)
        if (!capabilities.subtitles.burn) {
          return failure(`烧录脚本不可用：${capabilities.subtitles.detail}\n缺少 scripts/burn_subtitles.py 时先更新 oil-subtitle 并运行 setup.sh。`)
        }
        const skillDir = capabilities.subtitles.path
        const step = await burnStep(episode, skillDir)
        const started = startMediaJob({
          id: episode.id,
          field: 'burn',
          python: pythonOf(skillDir),
          steps: [step],
          label: `烧录：${episode.id}`,
        })
        if (!started.started) {
          return ok(`烧录已经在跑（pid ${started.job.pid}）：${episode.id}\n用 oil_media_job_status 查看进度，不要重复启动。`)
        }
        return ok([
          `已启动烧录（pid ${started.job.pid}）：${episode.id}`,
          `命令：${pythonOf(skillDir)} ${step.script} ${step.args.map((item) => (String(item).includes(' ') ? `"${item}"` : item)).join(' ')}`,
          `产物：${step.output}（原片不会被覆盖）`,
          '用 oil_media_job_status({ "id": ..., "field": "burn", "waitSec": 30 }) 等结果。',
        ].join('\n'))
      } catch (error) {
        return failure(`烧录失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_generate_cover',
    description:
      '启动本机 oil-cover 后台任务，按 3:4、4:3、16:9 三画幅生成封面并落到这一集文件夹。用 oil_media_job_status 看进度；缺 oil-cover 或 ZenMux 凭据时返回安装步骤。',
    parameters: coverParameters,
    meta: EXTERNAL_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        const capabilities = inspectCapabilities(settings)
        if (capabilities.covers.state !== 'ready') {
          return failure(`封面工作流不可用：${capabilities.covers.detail}\n安装：git clone https://github.com/oil-oil/oil-cover ~/.agents/skills/oil-cover，再按该仓库说明装依赖。`)
        }
        if (capabilities.zenmuxKey.state !== 'ready') {
          return failure('未配置 ZENMUX_API_KEY：封面生成使用 ZenMux，请在运行环境里配置该凭据后重试。')
        }
        const skillDir = capabilities.covers.path
        const step = coverStep(episode, skillDir, args.title)
        const started = startMediaJob({
          id: episode.id,
          field: 'coverJob',
          python: pythonOf(skillDir),
          steps: [step],
          label: `封面：${episode.id}`,
        })
        if (!started.started) {
          return ok(`封面生成已经在跑（pid ${started.job.pid}）：${episode.id}\n用 oil_media_job_status 查看进度，不要重复启动。`)
        }
        return ok([
          `已启动封面生成（pid ${started.job.pid}）：${episode.id}`,
          `命令：${pythonOf(skillDir)} ${step.script} ${step.args.map((item) => (String(item).includes(' ') ? `"${item}"` : item)).join(' ')}`,
          `产物：${step.output}（以及同目录的 4x3 / 16x9）`,
          '用 oil_media_job_status({ "id": ..., "field": "coverJob", "waitSec": 30 }) 等结果，完成后再 oil_prepare_visual_review。',
        ].join('\n'))
      } catch (error) {
        return failure(`生成封面失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_media_job_status',
    description:
      '查看一集后台媒体任务（字幕、烧录、封面）的进度与结果。可选 waitSec 异步等待最多 120 秒；不会阻塞宿主事件循环或被无限期挂住。',
    parameters: jobStatusParameters,
    meta: READ_META,
    async execute(args = {}, exec) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        const fields = typeof args.field === 'string' ? [args.field] : FIELDS
        const waitMs = Math.min(Math.max(Number(args.waitSec) || 0, 0), 120) * 1000
        const lines = []
        for (const field of fields) {
          const job = waitMs > 0
            ? await waitMediaJob(episode.id, field, waitMs, exec?.signal)
            : readJob(episode.id, field)
          lines.push(`- ${jobSummary(job, field)}`)
          if (job && job.status === 'error') {
            const tail = logTail(job.log, 1200).trim()
            if (tail !== '') lines.push(`  日志尾部：${tail}`)
          }
        }
        const covers = listCoverFiles(episode.path)
        if (covers.length > 0) {
          lines.push('', `封面产物 ${covers.length} 张：${covers.map((item) => item.name).join('、')}`)
        }
        return ok([`任务状态：${episode.id}`, ...lines].join('\n'))
      } catch (error) {
        return failure(`查询任务状态失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_media_job_cancel',
    description: '停止这一集由本插件启动且仍属于它的后台媒体任务（校对命令行后再 SIGTERM，不会杀别人的进程）。',
    parameters: jobCancelParameters,
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        const fields = typeof args.field === 'string' ? [args.field] : FIELDS
        const lines = []
        for (const field of fields) {
          const result = stopMediaJob(episode.id, field)
          lines.push(`- ${jobSummary(result.job, field)}${result.stopped ? '（已发送 SIGTERM）' : ''}`)
        }
        return ok(lines.join('\n'))
      } catch (error) {
        return failure(`停止任务失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_open_studio',
    description: '取回这一集绑定的 Screen Studio 工程路径；macOS 上同时尝试用系统默认程序打开，其他平台只返回路径由用户自己打开。',
    parameters: studioParameters,
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        if (!episode.studioPath) return failure(`这一集还没有绑定 Screen Studio 工程：${episode.id}\n先 oil_update_content 传 studioPath。`)
        if (!statSafe(episode.studioPath)) return failure(`绑定的工程已不存在：${episode.studioPath}\n用 oil_update_content 重新绑定。`)
        if (process.platform === 'darwin') {
          const child = spawn('open', [episode.studioPath], { detached: true, stdio: 'ignore' })
          child.unref()
          return ok(`已请求打开工程：${episode.studioPath}`)
        }
        return ok(`工程路径：${episode.studioPath}\n当前系统不是 macOS，插件不直接启动 Screen Studio；请在用户自己机器上打开该工程录制并导出。`)
      } catch (error) {
        return failure(`打开工程失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_open_subtitle_preview',
    description: '启动 oil-subtitle 的字幕预览编辑器（预览视频与可编辑字幕）并返回本机 URL；已在运行时复用记录的端口。',
    parameters: studioParameters,
    meta: EXTERNAL_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        const capabilities = inspectCapabilities(settings)
        if (capabilities.subtitles.state !== 'ready') {
          return failure(`字幕预览不可用：${capabilities.subtitles.detail}`)
        }
        const skillDir = capabilities.subtitles.path
        const registryFile = path.join(dataDir(), 'previews.json')
        const registry = readJson(registryFile, {}) || {}
        const recorded = registry[episode.id]
        if (recorded && recorded.url && recorded.pid && pidAlive(recorded.pid)) {
          return ok(`字幕预览已在运行：${recorded.url}\npid ${recorded.pid}`)
        }
        const manifest = path.join(workDirOf(episode), 'subtitle-manifest.json')
        const video = episode.rawVideo ?? episode.subtitledVideo
        const previewArgs = statSafe(manifest)
          ? [manifest]
          : (video && episode.transcript ? [video, episode.transcript] : [])
        if (previewArgs.length === 0) {
          return failure(`没有字幕清单或已校对字幕稿可预览：${episode.path}\n先跑 oil_generate_subtitles 生成字幕草稿。`)
        }
        const port = await findFreePort()
        if (port === null) return failure('找不到空闲端口（8765-8784）。')
        const python = pythonOf(skillDir)
        const child = spawn(python, [path.join(skillDir, 'scripts', 'preview_editor.py'), ...previewArgs], {
          detached: true,
          stdio: 'ignore',
          env: { ...process.env, PREVIEW_EDITOR_PORT: String(port) },
        })
        child.unref()
        const url = `http://127.0.0.1:${port}`
        try {
          await waitHttp(url, 8000)
        } catch (error) {
          try { process.kill(child.pid, 'SIGTERM') } catch { /* already gone */ }
          return failure(`字幕预览启动失败：${messageOf(error)}\n可以手动运行：${python} "${path.join(skillDir, 'scripts', 'preview_editor.py')}"`)
        }
        registry[episode.id] = { url, port, pid: child.pid, startedAt: Date.now() }
        writeJson(registryFile, registry)
        return ok(`字幕预览已启动：${url}\n在浏览器里核对专有名词与断句，用户确认后再 oil_burn_subtitles。`)
      } catch (error) {
        return failure(`打开字幕预览失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_prepare_visual_review',
    description:
      '把这一集文件夹里的三画幅封面作为图片内容交回，供核对构图、标题可读性、安全区、画幅适配和品牌一致性。三画幅不齐时拒绝审查并说明缺哪一档。',
    parameters: reviewParameters,
    meta: READ_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        if (episode.covers.length === 0) {
          return failure(`没有封面可审：${episode.path}\n先生成封面，或用文件工具把三画幅图片直接放进这一集文件夹，文件名以 _3x4.png / _4x3.png / _16x9.png 结尾。`)
        }
        const missing = missingCoverRatios(episode)
        if (missing.length > 0) {
          return failure(`缺少画幅：${missing.join('、')}。\n补齐三画幅后再审查（文件名以 _3x4.png / _4x3.png / _16x9.png 结尾，直接放在这一集文件夹里）。`)
        }
        const covers = COVER_RATIOS.map((ratio) => episode.covers.find((item) => item.ratio === ratio)).filter(Boolean)
        const images = []
        for (const cover of covers) {
          const image = readCoverImage(cover.path)
          if (image) images.push({ ...image, name: cover.name })
        }
        const lines = [
          `封面审查：${episode.id}（${covers.length} 张）`,
          ...covers.map((item) => `- ${item.name}［${item.ratio}］`),
          '三画幅齐。',
          '',
          '核对清单：主标题是否一眼可读、有无错别字、主体是否在安全区、3:4 与 16:9 的构图是否都成立、与栏目品牌是否一致。',
          '结论用 oil_save_visual_review 存回这一集，不通过就说清要改哪一点。',
        ]
        if (images.length === 0) return failure(`${lines.join('\n')}\n图片读不出来：文件太大或格式不支持。`)
        return okWithImages(lines.join('\n'), images)
      } catch (error) {
        return failure(`准备视觉审查失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_save_visual_review',
    description:
      '把封面视觉审查结论写进这一集的 visual-review.json 和 visual-review.md，记录 verdict、summary 和逐张封面的结构化 findings。三画幅不齐时不能存 pass。',
    parameters: saveReviewParameters,
    meta: WRITE_META,
    async execute(args = {}) {
      try {
        const settings = readSettings()
        const episode = findEpisode(settings, args.id)
        const summary = String(args.summary ?? '').trim()
        if (summary === '') return failure('summary 不能空：写清通过与否和具体问题。')
        if (args.verdict !== 'pass' && args.verdict !== 'needs_changes') {
          return failure('verdict 只能是 pass 或 needs_changes。')
        }
        if (!Array.isArray(args.findings)) {
          return failure('findings 必须是数组：逐张封面写 severity / asset / issue / suggestion，没有问题时传空数组。')
        }
        const findings = []
        for (const finding of args.findings) {
          const severity = finding && finding.severity
          const asset = String(finding?.asset ?? '').trim()
          const issue = String(finding?.issue ?? '').trim()
          if (!['info', 'warning', 'blocking'].includes(severity)) {
            return failure(`findings 里的 severity 只能是 info / warning / blocking：${JSON.stringify(finding)}`)
          }
          if (asset === '' || issue === '') {
            return failure(`findings 里的 asset 和 issue 不能空：${JSON.stringify(finding)}`)
          }
          const suggestion = String(finding?.suggestion ?? '').trim()
          findings.push({ severity, asset, issue, ...(suggestion === '' ? {} : { suggestion }) })
        }
        const missing = missingCoverRatios(episode)
        if (args.verdict === 'pass' && missing.length > 0) {
          return failure(`不能判定封面可用：缺少画幅 ${missing.join('、')}。\n补齐三个画幅（3:4、4:3、16:9）或改存不通过结论，不要用通过掩盖缺档。`)
        }
        const createdAt = new Date().toISOString()
        const paths = reviewPaths(episode.path)
        const record = { schemaVersion: 1, id: episode.id, createdAt, verdict: args.verdict, summary, findings }
        writeJson(paths.json, record)
        const verdictLabel = args.verdict === 'pass' ? '通过' : '需要修改'
        const rows = findings.length === 0
          ? '- 无'
          : findings.map((finding) => `- [${finding.severity}] ${finding.asset}：${finding.issue}${finding.suggestion === undefined ? '' : `；建议：${finding.suggestion}`}`).join('\n')
        const markdown = `# 视觉审查\n\n- 内容：${episode.id}\n- 结论：${verdictLabel}\n- 时间：${createdAt}\n\n## 总结\n\n${summary}\n\n## 问题清单\n\n${rows}\n`
        fs.writeFileSync(paths.markdown, markdown, 'utf8')
        return ok(`已保存审查结论：${paths.json}\n和 ${paths.markdown}\n${args.verdict === 'pass' ? '这一版封面可用。' : '按结论改完再生成一版。'}`)
      } catch (error) {
        return failure(`保存审查结论失败：${messageOf(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'oil_sync_publish',
    description:
      '用 ego-browser 回收已发布作品的标题、链接、播放 / 赞 / 评论，按标题或已存 id 对回本地片子并写入发布标记。90 秒内的重复调用复用缓存；需要已登录的创作者后台，未安装时明确不可用，不会编造数字。',
    parameters: syncParameters,
    meta: EXTERNAL_META,
    async execute(args = {}, exec) {
      try {
        const settings = readSettings()
        if (settings.enabledPlatforms.length === 0) {
          return failure('没有启用任何平台：先用 oil_creator_profile 启用要同步的平台。')
        }
        const platforms = typeof args.platform === 'string'
          ? settings.enabledPlatforms.filter((item) => item === args.platform)
          : settings.enabledPlatforms
        if (platforms.length === 0) return failure(`平台 ${args.platform} 不在启用列表里。`)
        const capabilities = inspectCapabilities(settings)
        if (capabilities.egoBrowser.state !== 'ready') {
          return failure(`数据回收不可用：${capabilities.egoBrowser.detail}\n安装 Ego Lite（https://lite.ego.app）并登录各平台创作者后台后重试；片库、脚本、字幕、封面不受影响。`)
        }
        const library = listEpisodes(settings)
        if (!library.exists) return failure(`内容目录不存在：${library.root}`)
        const scoped = typeof args.id === 'string' && args.id.trim() !== ''
          ? [findEpisode(settings, args.id)]
          : library.episodes
        if (scoped.length === 0) return failure('内容目录里没有可匹配的片子。')
        const cached = readCollectCache()
        const cacheFresh = cached !== null && Date.now() - Number(cached.fetchedAt) < 90_000
        let result
        let fromCache = false
        if (args.force !== true && cacheFresh && Array.isArray(cached.collected)) {
          const platformsFound = new Set(cached.collected.map((page) => page.platform))
          if (platforms.every((platform) => platformsFound.has(platform))) {
            result = {
              matched: applyCollected(cached.collected, scoped).length,
              pages: cached.collected.map((page) => ({
                platform: page.platform,
                count: Array.isArray(page.items) ? page.items.length : 0,
                loginRequired: page.loginRequired === true,
                error: typeof page.error === 'string' ? page.error : undefined,
              })),
            }
            fromCache = true
          }
        }
        if (!fromCache) {
          const targets = scoped.map((episode) => {
            const known = episode.publish && typeof episode.publish === 'object' ? episode.publish : {}
            const target = { title: episode.title }
            const remoteIds = Object.values(known).map((row) => row?.remoteId).filter((value) => typeof value === 'string' && value !== '')
            const urls = Object.values(known).map((row) => row?.url).filter((value) => typeof value === 'string' && value !== '')
            if (remoteIds.length > 0) target.remoteIds = remoteIds
            if (urls.length > 0) target.urls = urls
            return target
          })
          result = await syncPublish(scoped, platforms, targets, exec?.signal)
          writeJson(collectCacheFile(), { fetchedAt: Date.now(), collected: result.collected })
        }
        const lines = [
          `目标：${scoped.length === 1 ? `${scoped[0].id}（${scoped[0].stage}）` : `整个资料目录 ${scoped.length} 集`}`,
          `平台：${platforms.map((item) => PLATFORM_LABEL[item] || item).join('、')}`,
          `匹配 ${result.matched} 条${fromCache ? '（90 秒缓存）' : ''}`,
        ]
        for (const page of result.pages ?? []) {
          lines.push(`- ${PLATFORM_LABEL[page.platform] || page.platform}: ${page.count} 条${page.loginRequired ? '，需要登录' : ''}${page.error ? `，错误：${page.error}` : ''}`)
        }
        if (result.matched === 0) lines.push('没有标题足够接近的已发布作品；确认创作者后台已登录，或先用 oil_update_content 写入已发布链接 / id。')
        lines.push('已匹配的条目已写入发布标记（状态 published、链接、播放 / 赞 / 评论）。')
        return ok(lines.join('\n'))
      } catch (error) {
        return failure(`同步失败：${messageOf(error)}`)
      }
    },
  })

  let skillBody = ''
  try {
    skillBody = fs.readFileSync(new URL('./skills/creator-workbench/SKILL.md', import.meta.url), 'utf8')
  } catch (error) {
    ctx.logger?.warn?.(`agh-oil-creator: creator-workbench skill not loaded: ${messageOf(error)}`)
  }
  if (skillBody.trim() !== '') {
    ctx.skills.register({
      name: 'creator-workbench',
      description: '配置和使用内容工作台。首次使用、调整内容目录、整理目录、检查字幕/封面/发布能力，或推进一条内容时使用。',
      body: skillBody,
    })
  }
}

/** Named plugin entry referenced by package.json `agnes.plugins[0].export`. */
export const main = { name, apply }

