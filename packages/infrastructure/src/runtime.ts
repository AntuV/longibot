import { confirmGame, observeGame } from '../../features/src/games.js'
import { message, messageLimit, DomainError } from '../../features/src/model.js'
import type { ChatTask, ClipRequest } from '../../features/src/model.js'
import { playStory, triviaTick, triviaDelivered } from '../../features/src/games-play.js'
import type { PredictionsPort, ExternalPrediction } from '../../features/src/predictions.js'
import type { Store } from './store.js'
import type { Match, Riot } from './adapters/riot.js'
import type { Twitch } from './adapters/twitch.js'
import type { SoloBoom } from './adapters/soloboom.js'
import type { Discord } from './adapters/discord.js'
import { matchResult } from './adapters/riot.js'
import { ProviderError } from './adapters/http.js'

export type StateStore = Pick<Store, 'read' | 'change' | 'emit' | 'deliver'>
const predictionWindow = 300
const matchStatNumber = new Intl.NumberFormat('es-AR')

function gameAnnouncement (match: Match, puuid: string, result: NonNullable<ReturnType<typeof matchResult>>) {
  if (result === 'remake') return 'La partida de League of Legends terminó en remake.'

  const label = result === 'win' ? '¡Victoria!' : 'Derrota'
  const duration = Math.floor(match.info.gameDuration)
  const minutes = Math.floor(duration / 60)
  const seconds = String(duration % 60).padStart(2, '0')
  const stats = [`${label} ${minutes}:${seconds}`]
  const player = match.info.participants.find(p => p.puuid === puuid)
  if (player) {
    const { kills, deaths, assists, largestKillingSpree, totalMinionsKilled, neutralMinionsKilled, goldEarned, totalDamageDealtToChampions } = player
    if (kills !== undefined && deaths !== undefined && assists !== undefined) stats.push(`KDA ${kills}/${deaths}/${assists}`)
    if (largestKillingSpree !== undefined) stats.push(`Racha de ${largestKillingSpree} ${largestKillingSpree === 1 ? 'kill' : 'kills'}`)
    if (totalMinionsKilled !== undefined && neutralMinionsKilled !== undefined) stats.push(`${totalMinionsKilled + neutralMinionsKilled} CS`)
    if (goldEarned !== undefined) stats.push(`${matchStatNumber.format(goldEarned)} oro`)
    if (totalDamageDealtToChampions !== undefined) stats.push(`${matchStatNumber.format(totalDamageDealtToChampions)} daño a campeones`)
  }
  return stats.join(' · ')
}

function * soloBoomAnnouncements (text: string) {
  const prefix = '#SB6 '
  const textLimit = messageLimit - prefix.length
  while (text.length > textLimit) {
    const space = text.lastIndexOf(' ', textLimit)
    const limit = (text.codePointAt(textLimit - 1) ?? 0) > 0xffff ? textLimit - 1 : textLimit
    const cut = space > 0 ? space : limit
    yield prefix + text.slice(0, cut)
    text = text.slice(cut).trimStart()
  }
  if (text) yield prefix + text
}

export class Runtime {
  constructor (readonly store: StateStore, readonly riot: Pick<Riot, 'result' | 'history' | 'poll' | 'lol'>, readonly twitch: Pick<Twitch, 'announce' | 'send' | 'user' | 'createClip' | 'getClip'>, readonly predictions: PredictionsPort, readonly broadcasterId: string, readonly soloBoom?: Pick<SoloBoom, 'participants'>, readonly discord?: Pick<Discord, 'publishClip'>) {}
  async error (feature: string, error: unknown, now: number) {
    await this.store.change(s => { s.errors.push({ feature, at: now, message: error instanceof DomainError || error instanceof ProviderError ? error.message : 'Falla de integración; revisar conexión' }); s.errors = s.errors.slice(-100) })
  }

  async poll (now: number) {
    const s = await this.store.read()
    const { account } = s
    if (!account || !s.settings.tracking.enabled || (s.settings.tracking.onlyLive && !s.live)) return
    let active: Awaited<ReturnType<Riot['poll']>>
    try {
      // Reconcile stored unfinished games even when a later game is already active.
      for (const game of Object.values(s.games).filter(g => !g.endedAt || !g.result)) {
        const match = await this.riot.result(account, game.id)
        const result = match && matchResult(match, account.puuid)
        if (match) {
          await this.store.emit(state => {
            const tracked = state.games[game.id]
            if (!tracked) return []
            if (tracked.startedAt === null) tracked.startedAt = match.info.gameStartTimestamp
            if (result && !tracked.result && state.settings.tracking.enabled && state.settings.tracking.announceResult) {
              const text = gameAnnouncement(match, account.puuid, result)
              message(state, `game:result:${game.id}`, text, now).gameResultAnnouncement = true
            }
            return confirmGame(state, game.id, match.info.gameEndTimestamp ?? match.info.gameStartTimestamp + match.info.gameDuration * 1000, result ?? undefined)
          })
        }
      }
      // Recover games missed entirely during downtime, but do not emit new starts.
      const pending = Object.values(s.reminders).filter(r => ['awaiting_game_assignment', 'waiting_next_game'].includes(r.status))
      if (pending.length) {
        const ids = await this.riot.history(account, undefined, Math.min(...pending.map(r => r.createdAt)) - 4 * 3600_000)
        if (ids.length >= 20 && pending.some(r => r.status === 'waiting_next_game')) throw new DomainError('Historial incompleto para reconstruir la próxima partida; revisar recordatorios pendientes')
        for (const id of ids) {
          if (s.games[id]) continue
          const match = await this.riot.result(account, id)
          const result = match && matchResult(match, account.puuid)
          if (match) {
            await this.store.emit(state => {
              state.games[id] ??= { id, startedAt: match.info.gameStartTimestamp, queue: match.info.queueId, observedAt: now, historic: true }
              return confirmGame(state, id, match.info.gameEndTimestamp ?? match.info.gameStartTimestamp + match.info.gameDuration * 1000, result ?? undefined)
            })
          }
        }
        if (ids.length < 20) await this.store.emit(() => [{ id: `history:${now}`, type: 'tracking.reconciled.v1', at: now, data: { historyCompleteAfter: Math.min(...pending.map(r => r.createdAt)) } }])
      }
      active = await this.riot.poll(account, now)
      // Filtering eligibility applies to predictions, not the shared game cycle.
      await this.store.emit(state => observeGame(state, active, now))
    } catch (e) {
      await this.store.change(state => { state.tracking = 'unknown' })
      await this.error('riot', e, now)
      throw e
    }
    if (active && !s.games[active.id]?.soloBoomChecked && !s.games[active.id]?.endedAt) await this.checkSoloBoom(active.id, now)
  }

  private async checkSoloBoom (gameId: string, now: number) {
    if (!this.soloBoom) return
    let participants: Awaited<ReturnType<SoloBoom['participants']>>
    try { participants = await this.soloBoom.participants() } catch (error) {
      await this.error('soloboom', error, now)
      return
    }
    // Riot may detect the current match before SoloBoom does.
    if (participants === null) return
    const { allies, opponents } = participants
    const text = [allies && `Aliados: ${allies}`, opponents && `En contra: ${opponents}`].filter(Boolean).join(' | ')
    const announcements = [...soloBoomAnnouncements(text)]
    await this.store.change(s => {
      const game = s.games[gameId]
      if (!game || s.activeGame !== gameId || game.endedAt || game.soloBoomChecked) return
      game.soloBoomChecked = true
      for (const [part, text] of announcements.entries()) {
        message(s, `game:soloboom:${gameId}:${part}`, text, now).soloBoomGameId = gameId
      }
    })
  }

  async reconcilePredictions (now: number) {
    const s = await this.store.read()
    if (!Object.values(s.predictions).some(p => !['skipped', 'RESOLVED', 'CANCELED', 'conflict'].includes(p.status))) return
    const external = await this.predictions.list()
    const save = (gameId: string, p: ExternalPrediction, announceOpening = false) => this.store.change(state => {
      const link = state.predictions[gameId]!
      link.twitchId = p.id; link.status = p.status; link.outcomes = p.outcomes
      if (announceOpening && p.status === 'ACTIVE') {
        const invite = message(state, `prediction:invite:${p.id}`, `¡Se abrió la predicción! ${p.title} Elegí tu opción con puntos del canal desde el chat.`, now)
        invite.predictionInvite = { gameId, expiresAt: p.createdAt + predictionWindow * 1000 }
      }
    })
    for (const prediction of Object.values(s.predictions)) {
      if (['skipped', 'conflict', 'RESOLVED', 'CANCELED'].includes(prediction.status)) continue
      const game = s.games[prediction.gameId]
      if (!game) continue
      if (prediction.status === 'creating') {
        await this.store.change(state => { const p = state.predictions[game.id]!; p.status = 'creation_unknown'; p.reason = 'Respuesta incierta: vincular ID desde administración; no reintentar creación' })
        continue
      }
      if (prediction.status === 'creation_unknown') continue
      if (prediction.status === 'pending') {
        const settings = s.settings.predictions
        let reason: string | undefined
        if (!settings.enabled) reason = 'Feature deshabilitada'
        else if (s.settings.tracking.queues.length && !s.settings.tracking.queues.includes(game.queue)) reason = 'Cola no habilitada'
        else if (game.endedAt || !game.startedAt || now - game.startedAt >= settings.maxAgeSeconds * 1000) reason = 'Partida finalizada o detección tardía'
        const conflict = external.some(p => ['ACTIVE', 'LOCKED'].includes(p.status))
        if (reason || conflict) {
          await this.store.change(state => { const p = state.predictions[game.id]!; p.status = conflict ? 'conflict' : 'skipped'; p.reason = reason ?? 'Existe otra prediction pendiente en Twitch' }); continue
        }
        await this.store.change(state => { const p = state.predictions[game.id]!; p.status = 'creating'; p.createdAt = now; p.creationOptions = [settings.yes, settings.no] })
        try {
          const created = await this.predictions.create(settings.title, [settings.yes, settings.no], predictionWindow)
          external.push(created)
          await save(game.id, created, true)
        } catch (e) {
          await this.store.change(state => { const p = state.predictions[game.id]!; p.status = e instanceof ProviderError && e.status >= 400 && e.status < 500 ? 'conflict' : 'creation_unknown'; p.reason = 'Revisar Twitch antes de volver a operar' })
          await this.error('predictions', e, now)
        }
        continue
      }
      const current = external.find(p => p.id === prediction.twitchId) ?? (prediction.twitchId ? await this.predictions.get?.(prediction.twitchId) : undefined)
      if (!current) { await this.error('predictions', new DomainError('Prediction no encontrada en Twitch; requiere revisión'), now); continue }
      await save(game.id, current)
      if (['RESOLVED', 'CANCELED'].includes(current.status)) { await this.store.change(state => { delete state.predictions[game.id]!.requested }); continue }
      let requested = prediction.requested
      if (!requested && game.endedAt) {
        if (game.result === 'remake') requested = { status: 'CANCELED' }
        else if (s.settings.predictions.autoResolve && (game.result === 'win' || game.result === 'loss')) {
          const outcome = current.outcomes[game.result === 'win' ? 0 : 1]?.id
          if (outcome) requested = { status: 'RESOLVED', outcome }
        } else if (current.status === 'ACTIVE') requested = { status: 'LOCKED' }
      }
      if (!requested) continue
      if (requested.status === 'RESOLVED' && !current.outcomes.some(o => o.id === requested?.outcome)) { await this.error('predictions', new DomainError('Opción ganadora inválida'), now); continue }
      // Always lock before resolution; five minutes do not imply settlement.
      if (current.status === 'ACTIVE' && requested.status === 'RESOLVED') await save(game.id, await this.predictions.update(current.id, 'LOCKED'))
      if (requested.status !== 'LOCKED' || current.status === 'ACTIVE') await save(game.id, await this.predictions.update(current.id, requested.status, requested.outcome))
      await this.store.change(state => { delete state.predictions[game.id]!.requested })
    }
  }

  async deliverMessages (now: number) {
    const state = await this.store.read()
    // A crash after claim means the remote outcome is unknown. Never blindly resend.
    for (const m of Object.values(state.messages).filter(m => m.status === 'sending')) await this.store.change(s => { s.messages[m.id]!.status = 'unknown'; if (m.reminderId && s.reminders[m.reminderId]) s.reminders[m.reminderId]!.status = 'delivery_unknown' })
    const next = Object.values(state.messages).filter(m => m.status === 'pending').sort((a, b) => a.createdAt - b.createdAt)[0]
    if (!next) return
    const claimed = await this.store.change(s => {
      const m = s.messages[next.id]
      if (!m || m.status !== 'pending') return false
      if (m.feature && !s.settings[m.feature].enabled) { delete s.messages[m.id]; return false }
      if (m.gameResultAnnouncement && (!s.settings.tracking.enabled || !s.settings.tracking.announceResult)) {
        delete s.messages[m.id]
        return false
      }
      if (m.soloBoomGameId && (!s.settings.tracking.enabled || s.activeGame !== m.soloBoomGameId)) {
        delete s.messages[m.id]
        return false
      }
      if (m.predictionInvite) {
        const { gameId, expiresAt } = m.predictionInvite
        if (!s.settings.predictions.enabled || s.predictions[gameId]?.status !== 'ACTIVE' || now >= expiresAt) {
          delete s.messages[m.id]
          return false
        }
      }
      m.status = 'sending'; m.attempts++
      if (m.reminderId) { const r = s.reminders[m.reminderId]!; r.status = 'sending'; r.attempts++ }
      return true
    })
    if (!claimed) return
    try {
      const id = next.gameResultAnnouncement || next.soloBoomGameId
        ? await this.twitch.announce(this.broadcasterId, next.text, { fallbackToChat: false, ...(next.soloBoomGameId ? { color: 'blue' } : {}) })
        : next.predictionInvite
          ? await this.twitch.announce(this.broadcasterId, next.text)
          : await this.twitch.send(this.broadcasterId, next.text, next.replyTo)
      await this.store.change(s => {
        const m = s.messages[next.id]!
        triviaDelivered(s, m.id, now)
        m.status = 'sent'
        if (id !== undefined) m.externalId = id
        if (m.reminderId) {
          const r = s.reminders[m.reminderId]!
          r.status = 'sent'
          if (id !== undefined) r.messageId = id
        }
      })
    } catch (e) {
      const status = e instanceof ProviderError || e instanceof DomainError ? e.status : undefined
      const rejectedAnnouncement = (next.predictionInvite || next.gameResultAnnouncement || next.soloBoomGameId) && status !== undefined && status >= 400 && status < 500 && status !== 429
      if (rejectedAnnouncement || (next.replyTo && (status === 400 || status === 404 || status === 422))) {
        await this.store.change(s => {
          delete s.messages[next.id]
          if (next.feature === 'trivia' && next.id.startsWith('trivia:')) {
            const round = s.rounds[next.id.slice('trivia:'.length)]
            if (round?.status === 'pending') round.status = 'skipped'
          }
        })
        await this.error('chat', e, now)
        return
      }
      const definite = (e instanceof ProviderError && e.status >= 400 && e.status < 500) || e instanceof DomainError
      await this.store.change(s => { const m = s.messages[next.id]!; m.status = definite ? 'pending' : 'unknown'; if (m.reminderId) s.reminders[m.reminderId]!.status = definite ? 'queued' : 'delivery_unknown' })
      await this.error('chat', e, now)
    }
  }

  private async clipTask (task: ChatTask, clip: ClipRequest, now: number) {
    const unconfirmed = 'No pude confirmar que Twitch haya creado el clip.'
    const finish = (text: string) => this.store.change(s => {
      if (!s.chatTasks[task.id]) return false
      message(s, task.id, text, now, undefined, task.replyTo ?? clip.replyTo)
      delete s.chatTasks[task.id]
      return true
    })
    if (clip.submitted) {
      const { at, clipId } = clip.submitted
      if (!clipId) {
        await finish(unconfirmed)
        return
      }
      let confirmed: Awaited<ReturnType<Twitch['getClip']>>
      try { confirmed = await this.twitch.getClip(clipId) } catch (error) { await this.error('clips', error, now) }
      if (confirmed) {
        const finished = await finish(`¡Clip creado! ${confirmed.url}`)
        if (finished && this.discord) {
          try { await this.discord.publishClip(confirmed) } catch (error) { await this.error('discord', error, now) }
        }
      } else if (now - at >= 60_000) await finish(unconfirmed)
      return
    }
    if (now - task.at >= 30_000) {
      await finish('El pedido de clip llegó tarde. Volvé a usar !clip para capturar el momento actual.')
      return
    }
    // Persist the claim before calling Twitch so a worker restart cannot create a duplicate.
    const claimed = await this.store.change(s => {
      const pending = s.chatTasks[task.id]?.clip
      if (!pending || pending.submitted) return false
      pending.submitted = { at: now }
      return true
    })
    if (!claimed) return
    let clipId: string | undefined
    try {
      clipId = await this.twitch.createClip(this.broadcasterId, clip.title, task.actor.id)
    } catch (error) {
      await finish(error instanceof DomainError ? error.message : unconfirmed)
      await this.error('clips', error, now)
      return
    }
    if (clipId === undefined) {
      await finish('Para usar !clip tenés que seguir el canal.')
      return
    }
    await this.store.change(s => { s.chatTasks[task.id]!.clip!.submitted = { at: now, clipId } })
  }

  async chatTasks (now: number) {
    const state = await this.store.read()
    for (const task of Object.values(state.chatTasks)) {
      if (task.clip) {
        await this.clipTask(task, task.clip, now)
        continue
      }
      const [command, ...args] = task.text.split(/\s+/)
      const isLol = command?.toLowerCase() === '!lol'
      try {
        const current = await this.store.read()
        if (isLol) {
          if ((current.cooldowns.lol ?? 0) > now && !task.actor.admin) throw new DomainError('Consulta LoL en cooldown (120 segundos)', 429)
          if (!current.account) throw new DomainError('Cuenta Riot no configurada')
          await this.store.change(s => { s.cooldowns.lol = now + 120_000 })
          const result = await this.riot.lol(current.account, args.join(' '))
          await this.store.change(s => message(s, task.id, result, now, undefined, task.replyTo))
        } else if (current.settings.stories.enabled) {
          const guest = await this.twitch.user(args[0]!.replace(/^@/, ''))
          await this.store.change(s => {
            if (s.settings.stories.enabled) playStory(s, task.actor, { id: guest.id, name: guest.display_name, admin: false }, task.id, now, Math.random(), task.replyTo)
          })
        }
      } catch (e) {
        await this.store.change(s => {
          if (isLol || s.settings.stories.enabled) message(s, `error:${task.id}`, e instanceof DomainError ? e.message : 'No se pudo completar la consulta; intentá nuevamente.', now, undefined, task.replyTo)
        })
      }
      await this.store.change(s => { delete s.chatTasks[task.id] })
    }
  }

  async tick (now: number) {
    await this.store.deliver()
    await this.store.change(s => triviaTick(s, now, Math.random()))
    // Independent consumers keep working when one external integration fails.
    for (const [name, action] of [['predictions', () => this.reconcilePredictions(now)], ['chat-tasks', () => this.chatTasks(now)], ['chat', () => this.deliverMessages(now)]] as const) {
      try { await action() } catch (e) { await this.error(name, e, now) }
    }
  }
}
