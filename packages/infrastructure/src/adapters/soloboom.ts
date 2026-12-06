import { Http } from './http.js'

const checkUrl = 'https://bot-soloboom.onrender.com/check?player=longii'
const sectionHeading = /(?:^|[|\n]|\/\/|(?=En contra:))\s*(Aliados|A favor|Vs|En contra):/i

export class SoloBoom {
  constructor (readonly http = new Http()) {}

  async participants () {
    const text = await this.http.text(checkUrl)
    if (text.includes('NO está en partida ahora.')) return null

    const sections = text.split(sectionHeading)
    const allies: string[] = []
    const opponents: string[] = []
    for (let i = 1; i < sections.length; i += 2) {
      const heading = sections[i]!.toLowerCase()
      const names = sections[i + 1]!.trim()
      if (names) {
        const group = heading === 'aliados' || heading === 'a favor' ? allies : opponents
        group.push(names)
      }
    }
    return { allies: allies.join(' // '), opponents: opponents.join(' // ') }
  }
}
