import { Http } from './http.js'

const checkUrl = 'https://bot-soloboom.onrender.com/check?player=longii'
const opponentMarker = 'En contra: '

export class SoloBoom {
  constructor (readonly http = new Http()) {}

  async opponents () {
    const text = await this.http.text(checkUrl)
    const start = text.indexOf(opponentMarker)
    if (start === -1) return text.includes('NO está en partida ahora.') ? null : undefined
    return text.slice(start + opponentMarker.length).trim() || undefined
  }
}
