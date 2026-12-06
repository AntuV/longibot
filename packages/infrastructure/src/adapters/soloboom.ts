import { Http } from './http.js'

const checkUrl = 'https://bot-soloboom.onrender.com/check?player=longii'
const opponentSection = /(?:En contra:|(?:^|[|\n]|\/\/)\s*Vs:)(.*?)(?=(?:[|\n]|\/\/)\s*(?:Aliados|A favor):|$)/is

export class SoloBoom {
  constructor (readonly http = new Http()) {}

  async opponents () {
    const text = await this.http.text(checkUrl)
    const opponents = opponentSection.exec(text)
    if (!opponents) return text.includes('NO está en partida ahora.') ? null : undefined
    return opponents[1]?.trim() || undefined
  }
}
