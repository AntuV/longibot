import { DomainError } from '../../../features/src/model.js'
import { Http } from './http.js'

export class Discord {
  constructor (private readonly webhookUrl: string, private readonly http = new Http()) {}

  async publishClip ({ title, url }: { title: string, url: string }) {
    if (!/^https:\/\/discord\.com\/api\/(?:v10\/)?webhooks\/\d+\/[\w-]+$/.test(this.webhookUrl)) {
      throw new DomainError('La URL del webhook de Discord es inválida')
    }
    const plainTitle = title.replace(/\s+/g, ' ').trim().replace(/[\\\x60*_~|<>#[\]()]/g, '\\$&')
    await this.http.request(`${this.webhookUrl}?wait=true`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: `🎬 ${plainTitle || 'Clip de Twitch'}\n${url}`, allowed_mentions: { parse: [] } })
    })
  }
}
