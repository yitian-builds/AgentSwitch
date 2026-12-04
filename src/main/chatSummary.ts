/** Extracts metadata without retaining the message array, even when a chat is many MB. */
class MetadataReader {
  private readonly metadata: string[] = []
  private depth = 0
  private inString = false
  private escaped = false
  private key: string | null = null
  private expectKey = false
  private expect: 'colon' | 'messages' | null = null
  private skipping = false
  private sawMessages = false
  private messageCount = 0

  push(chunk: string): void {
    let keepFrom = this.skipping ? chunk.length : 0
    for (let i = 0; i < chunk.length; i++) {
      const char = chunk[i]
      if (this.inString) {
        if (this.key !== null && this.key.length < 64) this.key += char
        if (this.escaped) {
          this.escaped = false
        } else if (char === '\\') {
          this.escaped = true
        } else if (char === '"') {
          this.inString = false
          if (this.key !== null) {
            const key = this.key
            this.key = null
            this.expectKey = false
            if (key === '"messages"' || (key.endsWith('"') && key.includes('\\') && JSON.parse(key) === 'messages')) {
              this.expect = 'colon'
            }
          }
        }
        continue
      }
      if (char === ' ' || char === '\n' || char === '\r' || char === '\t') continue
      if (this.expect === 'colon') {
        if (char !== ':') throw new Error('Invalid messages field')
        this.expect = 'messages'
        continue
      }
      if (this.expect === 'messages') {
        if (char !== '[') throw new Error('Invalid messages array')
        this.metadata.push(chunk.slice(keepFrom, i), '[]')
        this.skipping = true
        this.sawMessages = true
        this.expect = null
        this.messageCount = 0
        this.depth++
        continue
      }

      if (this.skipping && this.depth === 2 && char !== ']') {
        if (!this.messageCount || char === ',') this.messageCount++
      }
      if (char === '"') {
        this.inString = true
        if (this.depth === 1 && this.expectKey) this.key = '"'
      } else if (char === '{' || char === '[') {
        if (this.depth === 0 && char === '{') this.expectKey = true
        this.depth++
      } else if (char === '}' || char === ']') {
        this.depth--
        if (this.skipping && this.depth === 1 && char === ']') {
          this.skipping = false
          keepFrom = i + 1
        }
      } else if (char === ',' && this.depth === 1) {
        this.expectKey = true
      }
    }
    if (!this.skipping) this.metadata.push(chunk.slice(keepFrom))
  }

  finish(): { json: string; messageCount: number } {
    if (!this.sawMessages || this.skipping || this.inString || this.depth !== 0) throw new Error('Incomplete chat metadata')
    return { json: this.metadata.join(''), messageCount: this.messageCount }
  }
}

export async function chatMetadata(chunks: Iterable<string> | AsyncIterable<string>) {
  const reader = new MetadataReader()
  for await (const chunk of chunks) reader.push(chunk)
  return reader.finish()
}
